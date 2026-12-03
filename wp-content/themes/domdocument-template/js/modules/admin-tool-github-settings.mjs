const SETTINGS_ELEMENT_ID='ddt-nastaveni-githubu-settings';
const ROOT_ID='ddt-nastaveni-githubu';
const ATTRIBUTES=Object.freeze({
CONNECT:'data-github-connect',
DISCONNECT:'data-github-disconnect',
RELOAD:'data-github-reload',
STATUS:'data-github-status',
NOTICE:'data-github-notice',
ACCOUNT:'data-github-account',
SECTION:'data-github-section',
LOG:'data-github-log',
});
const SECTIONS=Object.freeze({
REPOSITORY:'repozitar',
PAGES:'github-pages',
WORKFLOW:'workflow',
SECRETS:'tajne-hodnoty',
VARIABLES:'promenne',
});
const VALUE_STATES=Object.freeze({ON:'on',OFF:'off',ATTENTION:'attention',UNKNOWN:'unknown'});
const ACTIVE_RUN_STATES=Object.freeze(['queued','in_progress','waiting','requested','pending']);
const FAILED_CONCLUSIONS=Object.freeze(['failure','cancelled','timed_out','startup_failure']);
const CERTIFICATE_OK=Object.freeze(['approved','issued','uploaded']);
const CERTIFICATE_PROBLEM=Object.freeze(['errored','bad_authz','authorization_revoked','destroy_pending','dns_changed']);
const HEALTH_CHECKS=Object.freeze([
['dns_resolves',true],
['is_pointed_to_github_pages_server',true],
['is_proxied',null],
['is_cloudflare_ip',null],
['is_served_by_pages',true],
['is_https_eligible',true],
['responds_to_https',true],
['enforces_https',true],
['is_valid',true],
]);
const HEALTH_MESSAGES=Object.freeze(['reason','https_error','caa_error']);
const FIRST_LINE=/^[^\r\n]*/;
const COMMIT_MESSAGE_LENGTH=80;
const DIALOGIC_MODULES=['./dialogic/0.2.0/modules/string/hashCode.mjs','./dialogic/0.2.0/dialogic.mjs'];
const LOADED_ATTRIBUTE='data-module-loaded';
const FAILED_ATTRIBUTE='data-module-failed';
const CONFIRM_VALUE='yes';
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
class ToolError extends Error{
constructor(message,status=0)
{
super(message);
this.status=status;
}
}
let settings={};
const parts=function(key,...values)
{
const template=String(settings.texts?.[key]??key);
const result=[];
let index=0;
let last=0;
for(const match of template.matchAll(/%(?:(\d+)\$)?s/g)){
result.push(template.slice(last,match.index));
const value=values[match[1]?Number(match[1])-1:index++];
result.push(value instanceof Node?value.cloneNode(true):String(value??''));
last=match.index+match[0].length;
}
result.push(template.slice(last));
return result.filter((part)=>part!=='');
};
const text=(key,...values)=>parts(key,...values).map((part)=>part instanceof Node?part.textContent:part).join('');
const label=(dictionary,value)=>String(settings.texts?.[dictionary]?.[value]??value??'');
const element=function(tagName,classNames=[],content=[])
{
const node=document.createElement(tagName);
if(classNames.length){
node.className=classNames.join(' ');
}
node.append(...[content].flat(Infinity).filter((part)=>part!==null&&part!==undefined&&part!==''&&part!==false));
return node;
};
const externalLink=function(url,content)
{
const link=element('a',[],[content,element('span',[settings.classes.screenReader],[' '+text('newTab')])]);
link.href=url;
link.target='_blank';
link.rel='noopener noreferrer';
return link;
};
const formatTime=function(value,options={dateStyle:'medium',timeStyle:'short'})
{
const date=value instanceof Date?value:new Date(value);
if(Number.isNaN(date.getTime())){
return'';
}
try{
return new Intl.DateTimeFormat(settings.locale,options).format(date);
}catch{
return date.toLocaleString();
}
};
const formatDuration=function(milliseconds)
{
const seconds=Math.max(0,Math.round(milliseconds/1000));
return seconds>=60?text('durationMinutes',Math.floor(seconds/60),seconds%60):text('durationSeconds',seconds);
};
const button=function(caption,options={})
{
const classes=[settings.classes.button];
if(options.primary){
classes.push(settings.classes.buttonPrimary);
}
if(options.small){
classes.push(settings.classes.buttonSmall);
}
const node=element('button',classes,[caption]);
node.type=options.submit?'submit':'button';
if(options.label){
node.setAttribute('aria-label',options.label);
}
if(options.disabled){
node.disabled=true;
}
return node;
};
const notice=(type,content)=>element('div',[settings.classes.notice,type,settings.classes.inline],[element('p',[],content)]);
const description=(content)=>element('p',[settings.classes.description],[content]);
const byteLength=(value)=>new TextEncoder().encode(value).length;
const wait=(milliseconds)=>new Promise((resolve)=>setTimeout(resolve,milliseconds));
const ajax=async function(fields,errorKey)
{
let response;
try{
response=await fetch(settings.ajaxUrl,{method:'POST',credentials:'same-origin',body:new URLSearchParams(fields),signal:AbortSignal.timeout(settings.timeout)});
}catch(error){
throw new ToolError(text(errorKey,error?.name==='TimeoutError'?text('timeout',Math.round(settings.timeout/1000)):String(error?.message??error)));
}
let data=null;
try{
data=await response.json();
}catch{
data=null;
}
if(!data?.success){
throw new ToolError(text(errorKey,data?.data?.message??(response.ok?text('invalidAjax'):text('http',response.status,''))));
}
return data.data;
};
class GithubApi{
#token;
rateLimit=null;
scopes=null;
constructor(token)
{
this.#token=token;
}
static repo(suffix='')
{
return'/repos/'+encodeURIComponent(settings.owner)+'/'+encodeURIComponent(settings.name)+suffix;
}
async request(method,path,options={})
{
const headers={Accept:'application/vnd.github+json',Authorization:'Bearer '+this.#token,'X-GitHub-Api-Version':settings.apiVersion};
if(options.body!==undefined){
headers['Content-Type']='application/json';
}
let response;
try{
response=await fetch(settings.api+path,{
method,
headers,
body:options.body!==undefined?JSON.stringify(options.body):undefined,
credentials:'omit',
referrerPolicy:'no-referrer',
cache:'no-store',
signal:AbortSignal.timeout(settings.timeout),
});
}catch(error){
throw new ToolError(error?.name==='TimeoutError'?text('timeout',Math.round(settings.timeout/1000)):text('network'));
}
this.#readHeaders(response.headers);
let data=null;
if(response.status!==204){
try{
data=await response.json();
}catch{
data=null;
}
}
if(!response.ok){
throw new ToolError(this.#errorText(response,data,options.permission??''),response.status);
}
return{status:response.status,data};
}
#readHeaders(headers)
{
const limit=Number(headers.get('X-RateLimit-Limit'));
const remaining=Number(headers.get('X-RateLimit-Remaining'));
const reset=Number(headers.get('X-RateLimit-Reset'));
if(headers.has('X-RateLimit-Remaining')&&Number.isFinite(limit)&&Number.isFinite(remaining)){
this.rateLimit={limit,remaining,reset:Number.isFinite(reset)&&reset>0?new Date(reset*1000):null};
}
if(headers.has('X-OAuth-Scopes')){
this.scopes=headers.get('X-OAuth-Scopes')??'';
}
}
#errorText(response,data,permission)
{
const message=typeof data?.message==='string'?data.message:'';
const details=Array.isArray(data?.errors)
?data.errors.map((item)=>typeof item==='string'?item:String(item?.message??item?.code??'')).filter(Boolean).join('; ')
:'';
const githubText=[message,details].filter(Boolean).join(' – ');
if(response.status===401){
return text('unauthorized');
}
if((response.status===403||response.status===429)&&this.rateLimit?.remaining===0){
return text('rateLimit',this.rateLimit.reset?formatTime(this.rateLimit.reset,{timeStyle:'short'}):'?');
}
if(response.status===403&&/not accessible by (?:personal access|integration)|must have admin|admin rights|forbidden/i.test(message)&&permission){
return text('permission',permission,githubText);
}
return text('http',response.status,githubText||response.statusText);
}
}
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
const Dialogic=await getDialogic();
return new Promise((resolve)=>
{
const form=element('form');
const confirmButton=button(confirmLabel,{primary:true,submit:true});
confirmButton.value=CONFIRM_VALUE;
const cancelButton=button(text('cancel'),{submit:true});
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
class GithubTool{
#root;
#form;
#api=null;
#busy=false;
#user=null;
#repository=null;
#sections={};
#data={};
constructor(root)
{
this.#root=root;
this.#form=root.querySelector('form['+ATTRIBUTES.CONNECT+']');
for(const container of root.querySelectorAll('['+ATTRIBUTES.SECTION+']')){
this.#sections[container.getAttribute(ATTRIBUTES.SECTION)]={
container,
notice:element('div'),
content:element('div'),
placeholder:[...container.childNodes].map((node)=>node.cloneNode(true)),
};
}
this.#form?.addEventListener('submit',(event)=>
{
event.preventDefault();
const input=this.#tokenInput();
if(input&&!this.#busy){
this.connect(input.value.trim());
}
});
this.#find(ATTRIBUTES.DISCONNECT)?.addEventListener('click',()=>this.disconnect());
this.#find(ATTRIBUTES.RELOAD)?.addEventListener('click',()=>this.loadAll());
this.#rememberInput()?.addEventListener('change',()=>
{
if(!this.#rememberInput().checked){
this.#storeToken(null);
}
});
}
#find(attribute)
{
return this.#root.querySelector('['+attribute+']');
}
#tokenInput()
{
return document.getElementById(settings.tokenInputId);
}
#rememberInput()
{
return document.getElementById(settings.rememberInputId);
}
#storeToken(token)
{
try{
if(token===null){
sessionStorage.removeItem(settings.storageKey);
}else{
sessionStorage.setItem(settings.storageKey,token);
}
}catch(error){
console.warn('Nastavení GitHubu: sessionStorage nejde použít –',error?.message??error);
}
}
#storedToken()
{
try{
return sessionStorage.getItem(settings.storageKey);
}catch{
return null;
}
}
#setStatus(content,spinning=false)
{
this.#find(ATTRIBUTES.STATUS)?.replaceChildren(...(spinning?[element('span',['spinner','is-active'])]:[]),...content);
}
#setNotice(section,type,content=[])
{
const area=section?this.#sections[section]?.notice:this.#find(ATTRIBUTES.NOTICE);
area?.replaceChildren(...(type?[notice(type,content)]:[]));
}
#addNotice(section,type,content)
{
(section?this.#sections[section]?.notice:this.#find(ATTRIBUTES.NOTICE))?.append(notice(type,content));
}
#setBusy(busy)
{
this.#busy=busy;
for(const control of this.#root.querySelectorAll('button, input, select, textarea')){
if(busy&&!control.disabled){
control.disabled=true;
control.dataset.busyDisabled='true';
}else if(!busy&&control.dataset.busyDisabled){
control.disabled=false;
delete control.dataset.busyDisabled;
}
}
}
start()
{
const token=this.#storedToken();
if(token){
const remember=this.#rememberInput();
if(remember){
remember.checked=true;
}
this.connect(token);
}
}
async connect(token)
{
if(this.#busy){
return;
}
this.#setNotice(null,null);
if(token===''){
this.#setNotice(null,settings.classes.noticeError,parts('tokenEmpty'));
return;
}
if(!new RegExp('^(?:'+settings.tokenPattern+')$').test(token)){
this.#storeToken(null);
this.#setNotice(null,settings.classes.noticeError,parts('tokenFormat'));
return;
}
const api=new GithubApi(token);
this.#setBusy(true);
this.#setStatus([text('connecting')],true);
try{
this.#repository=(await api.request('GET',GithubApi.repo(),{permission:settings.permissions.metadata})).data;
}catch(error){
this.#setBusy(false);
this.#setStatus([]);
if(error instanceof ToolError&&(error.status===401||error.status===404)){
this.#storeToken(null);
}
this.#setNotice(null,settings.classes.noticeError,parts('connectFailed',error instanceof ToolError
?(error.status===404?text('repositoryNotFound',settings.repository):error.message)
:text('unexpectedError')));
if(!(error instanceof ToolError)){
console.error(error);
}
return;
}
this.#api=api;
this.#storeToken(this.#rememberInput()?.checked?token:null);
try{
this.#user=(await api.request('GET','/user')).data;
}catch{
this.#user=null;
}
const input=this.#tokenInput();
if(input){
input.value='';
}
this.#form?.classList.add(settings.classes.connected);
this.#find(ATTRIBUTES.DISCONNECT)?.removeAttribute('hidden');
this.#find(ATTRIBUTES.RELOAD)?.removeAttribute('hidden');
for(const section of Object.values(this.#sections)){
section.notice.replaceChildren();
section.content.replaceChildren();
section.container.replaceChildren(section.notice,section.content);
}
this.#setBusy(false);
await this.loadAll();
}
disconnect()
{
if(this.#busy){
return;
}
this.#api=null;
this.#user=null;
this.#repository=null;
this.#data={};
this.#storeToken(null);
this.#form?.classList.remove(settings.classes.connected);
this.#find(ATTRIBUTES.DISCONNECT)?.setAttribute('hidden','');
this.#find(ATTRIBUTES.RELOAD)?.setAttribute('hidden','');
this.#find(ATTRIBUTES.ACCOUNT)?.replaceChildren();
for(const section of Object.values(this.#sections)){
section.container.replaceChildren(...section.placeholder.map((node)=>node.cloneNode(true)));
}
this.#setStatus([]);
this.#setNotice(null,settings.classes.noticeSuccess,parts('disconnected'));
}
async loadAll(only=Object.values(SECTIONS))
{
if(!this.#api||this.#busy){
return;
}
this.#setBusy(true);
this.#setStatus([text('loading')],true);
const loaders={
[SECTIONS.REPOSITORY]:()=>this.#loadRepository(),
[SECTIONS.PAGES]:()=>this.#loadPages(),
[SECTIONS.WORKFLOW]:()=>this.#loadWorkflow(),
[SECTIONS.SECRETS]:()=>this.#loadSecrets(),
[SECTIONS.VARIABLES]:()=>this.#loadVariables(),
};
await Promise.all(only.filter((id)=>loaders[id]&&this.#sections[id]).map(async(id)=>
{
try{
await loaders[id]();
}catch(error){
if(!(error instanceof ToolError)){
console.error(error);
}
this.#sections[id].content.replaceChildren(notice(settings.classes.noticeError,parts('sectionFailed',error instanceof ToolError?error.message:text('unexpectedError'))));
}
}));
this.#renderAccount();
this.#setBusy(false);
this.#setStatus([text('loaded',formatTime(new Date(),{timeStyle:'short'}))]);
}
#renderAccount()
{
const container=this.#find(ATTRIBUTES.ACCOUNT);
if(!container||!this.#api){
return;
}
const lines=[];
const login=this.#user?.login;
const tokenKind=this.#api.scopes===null?text('tokenFineGrained'):text('tokenClassic',this.#api.scopes||'—');
lines.push(element('p',[],login
?parts('connectedAs',externalLink(String(this.#user.html_url??''),login),tokenKind)
:parts('connectedUnknown',tokenKind)));
if(this.#api.rateLimit){
const{limit,remaining,reset}=this.#api.rateLimit;
lines.push(description(text('rateLimitInfo',remaining,limit,reset?formatTime(reset,{timeStyle:'short'}):'?')));
}
if(this.#api.scopes!==null){
lines.push(description(text('classicTokenHint')));
}
container.replaceChildren(...lines);
}
async #perform(change)
{
const{section,operation,target='',value='',confirmText='',confirmLabel='',execute,success,reload=[section],reloadDelay=0}=change;
if(!this.#api||this.#busy){
return false;
}
if(confirmText){
let confirmed=false;
try{
confirmed=await confirmDialog(text('confirmTitle',settings.operations[operation]?.label??operation),confirmText,confirmLabel||text('confirm'));
}catch(error){
console.error(error);
this.#setNotice(section,settings.classes.noticeError,parts('dialogsUnavailable'));
return false;
}
if(!confirmed){
return false;
}
}
this.#setBusy(true);
this.#setNotice(section,null);
this.#setStatus([text('changing')],true);
let succeeded=false;
try{
const started=await ajax({
action:settings.logStartAction,
[settings.nonceName]:settings.logNonce,
[settings.fields.operation]:operation,
[settings.fields.target]:target,
[settings.fields.value]:value,
},'logStartFailed');
const logId=String(started?.id??'');
this.#addLogRow(started?.entry);
let result;
try{
result=await execute();
}catch(error){
await this.#finishLog(section,logId,settings.logStates.error,error instanceof ToolError?error.message:String(error?.message??error));
throw error;
}
succeeded=true;
this.#setNotice(section,settings.classes.noticeSuccess,typeof success==='function'?success(result):[success]);
await this.#finishLog(section,logId,settings.logStates.ok,'');
}catch(error){
if(!(error instanceof ToolError)){
console.error(error);
}
if(!succeeded){
this.#setNotice(section,settings.classes.noticeError,parts('changeFailed',error instanceof ToolError?error.message:text('unexpectedError')));
}
}finally{
this.#setBusy(false);
this.#setStatus([]);
}
if(reloadDelay>0){
this.#setStatus([text('waitingForGithub')],true);
await wait(reloadDelay);
}
await this.loadAll(reload);
return succeeded;
}
async #finishLog(section,id,state,message)
{
if(id===''){
return;
}
try{
const data=await ajax({
action:settings.logAction,
[settings.nonceName]:settings.logNonce,
[settings.fields.id]:id,
[settings.fields.state]:state,
[settings.fields.message]:message,
},'logFailed');
this.#addLogRow(data?.entry);
}catch(error){
this.#addNotice(section,settings.classes.noticeWarning,[error instanceof ToolError?error.message:String(error)]);
}
}
#addLogRow(entry)
{
const body=this.#find(ATTRIBUTES.LOG);
if(!body||!entry?.id){
return;
}
const results={ok:text('logOk'),error:text('logError',entry.message),unknown:text('logUnknown')};
const row=element('tr',[],[entry.time,entry.user,entry.repository,entry.change,results[entry.state]??text('logPending')].map((cell)=>element('td',[],[String(cell??'')])));
row.dataset.id=entry.id;
const existing=[...body.rows].find((item)=>item.dataset.id===entry.id);
if(existing){
existing.replaceWith(row);
return;
}
for(const empty of[...body.rows].filter((item)=>item.cells.length===1)){
empty.remove();
}
body.prepend(row);
}
#permission(operation)
{
return settings.operations[operation]?.permission??'';
}
#settingsTable(rows)
{
const body=element('tbody',[],rows.filter(Boolean).map(([name,value])=>
{
const header=element('th',[],[name]);
header.scope='row';
return element('tr',[],[header,element('td',[],[value])]);
}));
return element('table',[settings.classes.widefat,settings.classes.striped,settings.classes.settings],[body]);
}
#optionsTable(labelledBy,rows)
{
const head=element('tr',[],[text('columnOption'),text('columnNow'),text('columnChange')].map((caption)=>
{
const cell=element('th',[],[caption]);
cell.scope='col';
return cell;
}));
const table=element('table',[settings.classes.widefat,settings.classes.striped,settings.classes.zoneSettings],[element('thead',[],[head]),element('tbody',[],rows)]);
table.setAttribute('aria-labelledby',labelledBy);
return table;
}
#optionRow(row)
{
const header=element('th',[],[element('strong',[],[row.label]),row.hint?description(row.hint):null]);
header.scope='row';
const stateCell=element('td',[settings.classes.state],[element('strong',[],[row.value]),row.details?.length?description(row.details.flatMap((detail,index)=>index?[' · ',detail]:[detail])):null]);
if(row.state){
stateCell.classList.add(settings.classes.statePrefix+row.state);
}
return element('tr',[],[header,stateCell,element('td',[settings.classes.control],row.controls?.length?row.controls:['—'])]);
}
#headingId(section)
{
return ROOT_ID+'-'+section;
}
async #loadRepository()
{
this.#repository=(await this.#api.request('GET',GithubApi.repo(),{permission:settings.permissions.metadata})).data;
const repository=this.#repository??{};
const visibility=String(repository.visibility??(repository.private?'private':'public'));
const branch=String(repository.default_branch??'');
const role=repository.permissions?.admin?'admin':(repository.permissions?.maintain?'maintain':(repository.permissions?.push?'push':'pull'));
const rows=[
[text('repository'),externalLink(String(repository.html_url??settings.links.repository),String(repository.full_name??settings.repository))],
[text('visibility'),[label('visibilities',visibility),visibility==='private'&&settings.usesGithubPages?description(text('privatePagesHint')):null]],
[text('defaultBranch'),[element('code',[],[branch]),settings.localBranch&&branch&&settings.localBranch!==branch?element('p',[settings.classes.warning],[text('branchMismatch',settings.localBranch,branch)]):description(text('defaultBranchHint'))]],
[text('lastPush'),formatTime(repository.pushed_at)||'—'],
[text('yourRole'),[label('roles',role),role!=='admin'?description(text('roleHint')):null]],
];
if(repository.archived){
rows.push([text('archived'),element('p',[settings.classes.warning],[text('archivedHint')])]);
}
this.#sections[SECTIONS.REPOSITORY].content.replaceChildren(this.#settingsTable(rows));
}
async #loadPages()
{
let pages=null;
try{
pages=(await this.#api.request('GET',GithubApi.repo('/pages'),{permission:settings.permissions.pages})).data;
}catch(error){
if(!(error instanceof ToolError&&error.status===404)){
throw error;
}
}
this.#data.pages=pages;
this.#renderPages();
}
#renderPages(health=null)
{
const pages=this.#data.pages;
const content=[];
const op=settings.ops;
if(!settings.usesGithubPages){
content.push(notice(pages?settings.classes.noticeWarning:settings.classes.noticeInfo,parts(pages?'pagesNotUsedEnabled':'pagesNotUsedDisabled',settings.hostingLabel)));
}
const rows=[];
const enabledControls=[];
if(!pages){
if(settings.usesGithubPages){
const enable=button(text('pagesEnable'),{primary:true});
enable.addEventListener('click',()=>this.#perform({
section:SECTIONS.PAGES,
operation:op.pagesCreate,
execute:()=>this.#api.request('POST',GithubApi.repo('/pages'),{body:{build_type:settings.values.workflow},permission:this.#permission(op.pagesCreate)}),
success:text('pagesEnabled'),
}));
enabledControls.push(enable);
}
}else{
const disable=button(text('pagesDisable'),{primary:!settings.usesGithubPages});
disable.addEventListener('click',()=>this.#perform({
section:SECTIONS.PAGES,
operation:op.pagesDelete,
confirmText:text(settings.usesGithubPages?'pagesDisableConfirm':'pagesDisableConfirmCloudflare'),
confirmLabel:text('pagesDisable'),
execute:()=>this.#api.request('DELETE',GithubApi.repo('/pages'),{permission:this.#permission(op.pagesDelete)}),
success:text('pagesDisabled'),
}));
enabledControls.push(disable);
}
const enabledDetails=[];
if(pages?.html_url){
enabledDetails.push(externalLink(String(pages.html_url),String(pages.html_url)));
}
if(pages?.status){
enabledDetails.push(text('pagesStatus',label('pagesStatuses',pages.status)));
}
if(pages&&pages.public===false){
enabledDetails.push(text('pagesPrivate'));
}
enabledDetails.push(text('recommended',text(settings.usesGithubPages?'on':'off')));
rows.push(this.#optionRow({
label:text('pagesSite'),
hint:text('pagesSiteHint'),
value:text(pages?'on':'off'),
state:pages?(settings.usesGithubPages?VALUE_STATES.ON:VALUE_STATES.ATTENTION):(settings.usesGithubPages?VALUE_STATES.ATTENTION:VALUE_STATES.OFF),
details:enabledDetails,
controls:enabledControls,
}));
if(pages){
const buildType=String(pages.build_type??settings.values.legacy);
const sourceControls=[];
const sourceDetails=[];
if(buildType!==settings.values.workflow){
sourceDetails.push(text('pagesSourceBranch',String(pages.source?.branch??'?'),String(pages.source?.path??'/')));
sourceDetails.push(text('recommended',label('sources',settings.values.workflow)));
const toWorkflow=button(text('pagesSourceToWorkflow'),{primary:true});
toWorkflow.addEventListener('click',()=>this.#perform({
section:SECTIONS.PAGES,
operation:op.pagesSource,
value:settings.values.workflow,
execute:()=>this.#api.request('PUT',GithubApi.repo('/pages'),{body:{build_type:settings.values.workflow},permission:this.#permission(op.pagesSource)}),
success:text('pagesSourceChanged'),
}));
const build=button(text('pagesBuild'));
build.addEventListener('click',()=>this.#perform({
section:SECTIONS.PAGES,
operation:op.pagesBuild,
execute:()=>this.#api.request('POST',GithubApi.repo('/pages/builds'),{permission:this.#permission(op.pagesBuild)}),
success:text('pagesBuildRequested'),
}));
sourceControls.push(toWorkflow,' ',build);
}else{
sourceDetails.push(text('pagesSourceWorkflowHint'));
}
rows.push(this.#optionRow({
label:text('pagesSource'),
hint:text('pagesSourceHint'),
value:label('sources',buildType),
state:buildType===settings.values.workflow?VALUE_STATES.ON:VALUE_STATES.ATTENTION,
details:sourceDetails,
controls:sourceControls,
}));
const cname=String(pages.cname??'');
const domainDetails=[];
if(settings.expectedDomain&&cname!==settings.expectedDomain){
domainDetails.push(text('pagesDomainExpected',settings.expectedDomain));
}
if(cname&&pages.protected_domain_state){
domainDetails.push(label('domainStates',pages.protected_domain_state));
}
if(pages.pending_domain_unverified_at){
domainDetails.push(text('pagesDomainUnverifiedAt',formatTime(pages.pending_domain_unverified_at)));
}
rows.push(this.#optionRow({
label:text('pagesDomain'),
hint:text('pagesDomainHint'),
value:cname||text('pagesNoDomain'),
state:settings.expectedDomain&&cname!==settings.expectedDomain?VALUE_STATES.ATTENTION:(cname?VALUE_STATES.ON:VALUE_STATES.OFF),
details:domainDetails,
controls:[this.#domainForm(cname)],
}));
const certificate=pages.https_certificate??null;
const certificateState=String(certificate?.state??'');
const certificateDetails=[];
if(certificate?.description){
certificateDetails.push(String(certificate.description));
}
if(Array.isArray(certificate?.domains)&&certificate.domains.length){
certificateDetails.push(text('certificateDomains',certificate.domains.join(', ')));
}
if(certificate?.expires_at){
certificateDetails.push(text('certificateExpires',formatTime(certificate.expires_at,{dateStyle:'medium'})));
}
rows.push(this.#optionRow({
label:text('certificate'),
hint:text('certificateHint'),
value:certificate?label('certificateStates',certificateState):text(cname?'certificateNone':'certificateGithubIo'),
state:!certificate?(cname?VALUE_STATES.OFF:VALUE_STATES.ON):(CERTIFICATE_OK.includes(certificateState)?VALUE_STATES.ON:(CERTIFICATE_PROBLEM.includes(certificateState)?VALUE_STATES.ATTENTION:VALUE_STATES.OFF)),
details:certificateDetails,
}));
const enforced=pages.https_enforced===true;
const https=button(text(enforced?'turnOff':'turnOn'),{label:text(enforced?'turnOffLabel':'turnOnLabel',text('pagesHttps'))});
https.addEventListener('click',()=>this.#perform({
section:SECTIONS.PAGES,
operation:op.pagesHttps,
value:enforced?settings.values.off:settings.values.on,
confirmText:enforced?text('pagesHttpsOffConfirm'):'',
confirmLabel:text('turnOff'),
execute:()=>this.#api.request('PUT',GithubApi.repo('/pages'),{body:{https_enforced:!enforced},permission:this.#permission(op.pagesHttps)}),
success:text(enforced?'pagesHttpsOff':'pagesHttpsOn'),
}));
rows.push(this.#optionRow({
label:text('pagesHttps'),
hint:text('pagesHttpsHint'),
value:text(enforced?'on':'off'),
state:enforced?VALUE_STATES.ON:VALUE_STATES.OFF,
details:enforced?[]:[text('recommended',text('on'))],
controls:[https],
}));
const check=button(text('healthCheck'));
check.addEventListener('click',()=>this.#checkHealth());
rows.push(this.#optionRow({
label:text('health'),
hint:text('healthHint'),
value:health?text('healthDone'):'—',
details:[],
controls:[check],
}));
}
content.push(this.#optionsTable(this.#headingId(SECTIONS.PAGES),rows));
if(health){
content.push(health);
}
content.push(description([text('pagesPermissionHint'),' ',externalLink(settings.links.pagesSettings,text('onGithub'))]));
this.#sections[SECTIONS.PAGES].content.replaceChildren(...content);
}
#domainForm(cname)
{
const op=settings.ops;
const input=element('input',[settings.classes.regularText]);
input.type='text';
input.required=true;
input.value=cname||settings.expectedDomain||'';
input.spellcheck=false;
input.autocomplete='off';
input.setAttribute('aria-label',text('pagesDomain'));
input.placeholder='example.cz';
const save=button(text('save'),{submit:true,label:text('saveLabel',text('pagesDomain'))});
const form=element('form',[settings.classes.githubForm],[input,' ',save]);
form.addEventListener('submit',(event)=>
{
event.preventDefault();
const domain=input.value.trim().toLowerCase().replace(/\.$/,'');
if(!new RegExp('^(?:'+settings.domainPattern+')$').test(domain)){
this.#setNotice(SECTIONS.PAGES,settings.classes.noticeError,parts('invalidDomain',domain));
return;
}
if(domain===cname){
this.#setNotice(SECTIONS.PAGES,settings.classes.noticeInfo,parts('unchanged'));
return;
}
this.#perform({
section:SECTIONS.PAGES,
operation:op.pagesDomain,
value:domain,
confirmText:cname?text('pagesDomainChangeConfirm',cname,domain):'',
confirmLabel:text('save'),
execute:()=>this.#api.request('PUT',GithubApi.repo('/pages'),{body:{cname:domain},permission:this.#permission(op.pagesDomain)}),
success:text('pagesDomainSaved',domain),
});
});
if(cname){
const remove=button(text('pagesDomainRemove'),{label:text('pagesDomainRemoveLabel')});
remove.addEventListener('click',()=>this.#perform({
section:SECTIONS.PAGES,
operation:op.pagesDomain,
value:'',
confirmText:text('pagesDomainRemoveConfirm',cname),
confirmLabel:text('pagesDomainRemove'),
execute:()=>this.#api.request('PUT',GithubApi.repo('/pages'),{body:{cname:null},permission:this.#permission(op.pagesDomain)}),
success:text('pagesDomainRemoved'),
}));
form.append(' ',remove);
}
return form;
}
async #checkHealth()
{
if(!this.#api||this.#busy){
return;
}
this.#setBusy(true);
this.#setNotice(SECTIONS.PAGES,null);
this.#setStatus([text('healthChecking')],true);
let result=null;
try{
for(let attempt=0;attempt<settings.healthPollLimit&&result===null;attempt++){
if(attempt>0){
await wait(settings.healthPollInterval);
}
const response=await this.#api.request('GET',GithubApi.repo('/pages/health'),{permission:this.#permission(settings.ops.pagesDomain)});
if(response.status===200&&response.data){
result=response.data;
}
}
if(result===null){
this.#setNotice(SECTIONS.PAGES,settings.classes.noticeInfo,parts('healthPending'));
}
}catch(error){
if(!(error instanceof ToolError)){
console.error(error);
}
this.#setNotice(SECTIONS.PAGES,settings.classes.noticeError,parts('healthFailed',error instanceof ToolError?error.message:text('unexpectedError')));
}finally{
this.#setBusy(false);
this.#setStatus([]);
}
if(result){
this.#renderPages(this.#healthResult(result));
this.#renderAccount();
}
}
#healthResult(result)
{
const box=element('div',[settings.classes.githubDetails]);
box.append(element('h3',[],[text('healthTitle',formatTime(new Date(),{timeStyle:'short'}))]));
for(const[key,domain]of[['domain',result.domain],['alt_domain',result.alt_domain]]){
if(!domain||typeof domain!=='object'){
continue;
}
const items=[];
for(const[field,good]of HEALTH_CHECKS){
if(typeof domain[field]!=='boolean'){
continue;
}
const value=domain[field];
const item=element('li',[],[text('healthLine',label('healthLabels',field),text(value?'yes':'no'))]);
if(good!==null){
item.classList.add(settings.classes.statePrefix+(value===good?'ok':'error'));
}
items.push(item);
}
for(const field of HEALTH_MESSAGES){
if(typeof domain[field]==='string'&&domain[field]!==''){
items.push(element('li',[settings.classes.statePrefix+'error'],[text('healthLine',label('healthLabels',field),domain[field])]));
}
}
box.append(element('h4',[],[text(key==='domain'?'healthDomain':'healthAltDomain',String(domain.host??''))]),element('ul',[],items));
}
if(box.children.length===1){
box.append(description(text('healthEmpty')));
}
return box;
}
async #loadWorkflow()
{
const file=encodeURIComponent(settings.workflowFile);
let workflow=null;
try{
workflow=(await this.#api.request('GET',GithubApi.repo('/actions/workflows/'+file),{permission:settings.permissions.actions})).data;
}catch(error){
if(!(error instanceof ToolError&&error.status===404)){
throw error;
}
}
const runs=workflow
?(await this.#api.request('GET',GithubApi.repo('/actions/workflows/'+file+'/runs?per_page='+settings.runsPerPage),{permission:settings.permissions.actions})).data?.workflow_runs??[]
:[];
this.#data.workflow=workflow;
this.#data.runs=Array.isArray(runs)?runs:[];
this.#renderWorkflow();
}
#renderWorkflow()
{
const{workflow,runs}=this.#data;
const section=this.#sections[SECTIONS.WORKFLOW];
const op=settings.ops;
if(!workflow){
section.content.replaceChildren(notice(settings.classes.noticeWarning,parts('workflowMissing',settings.workflowFile)));
return;
}
const content=[];
const state=String(workflow.state??'');
const active=state==='active';
const branch=String(this.#repository?.default_branch??'');
const dispatch=button(text('workflowDispatch',branch||'?'),{primary:true,disabled:!active||branch===''});
dispatch.addEventListener('click',()=>this.#perform({
section:SECTIONS.WORKFLOW,
operation:op.workflowDispatch,
target:branch,
execute:()=>this.#api.request('POST',GithubApi.repo('/actions/workflows/'+encodeURIComponent(settings.workflowFile)+'/dispatches'),{body:{ref:branch},permission:this.#permission(op.workflowDispatch)}),
success:(response)=>response?.data?.html_url
?parts('workflowDispatchedRun',externalLink(String(response.data.html_url),text('workflowRunLink')))
:parts('workflowDispatched'),
reloadDelay:settings.dispatchReloadDelay,
}));
const toggle=button(text(active?'workflowDisable':'workflowEnable'));
toggle.addEventListener('click',()=>this.#perform({
section:SECTIONS.WORKFLOW,
operation:active?op.workflowDisable:op.workflowEnable,
confirmText:active?text('workflowDisableConfirm'):'',
confirmLabel:text('workflowDisable'),
execute:()=>this.#api.request('PUT',GithubApi.repo('/actions/workflows/'+encodeURIComponent(settings.workflowFile)+(active?'/disable':'/enable')),{permission:this.#permission(active?op.workflowDisable:op.workflowEnable)}),
success:text(active?'workflowDisabled':'workflowEnabled'),
}));
const stateLine=element('p',[],parts('workflowState',element('strong',[],[label('workflowStates',state)])));
if(workflow.html_url){
stateLine.append(' ',externalLink(settings.links.actions,text('onGithub')));
}
content.push(stateLine);
if(!active){
content.push(element('p',[settings.classes.warning],[text('workflowInactiveHint')]));
}
content.push(element('p',[settings.classes.actions],[dispatch,toggle]),description(text('workflowDispatchHint')));
if(settings.localHead){
const short=settings.localHead.slice(0,7);
const localRun=runs.find((run)=>run.head_sha===settings.localHead);
if(settings.localPushed===false){
content.push(element('p',[settings.classes.warning],[text('localNotPushed',short)]));
}else if(!localRun&&runs.length){
content.push(element('p',[settings.classes.warning],[text('localNoRun',short)]));
}
}
if(!runs.length){
content.push(element('p',[],[text('runsEmpty')]));
}else{
const head=element('tr',[],[text('columnRun'),text('columnCommit'),text('columnState'),text('columnWhen'),text('columnActions')].map((caption)=>
{
const cell=element('th',[],[caption]);
cell.scope='col';
return cell;
}));
const body=element('tbody');
for(const run of runs){
body.append(this.#runRow(run));
}
const table=element('table',[settings.classes.widefat,settings.classes.striped,settings.classes.githubRuns],[element('caption',[settings.classes.screenReader],[text('runsCaption')]),element('thead',[],[head]),body]);
content.push(table);
}
section.content.replaceChildren(...content);
}
#runRow(run)
{
const op=settings.ops;
const id=String(run.id??'');
const number=String(run.run_number??'');
const status=String(run.status??'');
const conclusion=String(run.conclusion??'');
const active=ACTIVE_RUN_STATES.includes(status);
const runCell=element('td',[],[
run.html_url?externalLink(String(run.html_url),'#'+number):'#'+number,
description([label('events',String(run.event??'')),run.head_branch?' · '+run.head_branch:'',Number(run.run_attempt)>1?' · '+text('runAttempt',run.run_attempt):'']),
]);
const sha=String(run.head_sha??'');
const message=String(run.head_commit?.message??run.display_title??'').match(FIRST_LINE)?.[0]??'';
const commitCell=element('td',[],[
element('code',[],[sha.slice(0,7)]),
sha!==''&&sha===settings.localHead?[' ',element('strong',[],[text('runLocalHead')])]:null,
message?description(message.length>COMMIT_MESSAGE_LENGTH?message.slice(0,COMMIT_MESSAGE_LENGTH-1)+'…':message):null,
]);
const stateCell=element('td',[settings.classes.state],[element('strong',[],[active||status!=='completed'?label('runStates',status):label('runConclusions',conclusion)])]);
stateCell.classList.add(settings.classes.statePrefix+(active?VALUE_STATES.OFF:(conclusion==='success'?VALUE_STATES.ON:(FAILED_CONCLUSIONS.includes(conclusion)?VALUE_STATES.ATTENTION:VALUE_STATES.OFF))));
const started=run.run_started_at??run.created_at;
const whenCell=element('td',[],[formatTime(started)||'—']);
if(!active&&started&&run.updated_at){
const duration=new Date(run.updated_at).getTime()-new Date(started).getTime();
if(Number.isFinite(duration)&&duration>=0){
whenCell.append(description(text('runDuration',formatDuration(duration))));
}
}
const actions=[];
const runPath=GithubApi.repo('/actions/runs/'+encodeURIComponent(id));
const runAction=(operation,caption,suffix,successKey,confirmKey='')=>
{
const node=button(caption,{small:true,label:text('runActionLabel',caption,number)});
node.addEventListener('click',()=>this.#perform({
section:SECTIONS.WORKFLOW,
operation,
target:id,
value:number,
confirmText:confirmKey?text(confirmKey,number):'',
confirmLabel:caption,
execute:()=>this.#api.request('POST',runPath+suffix,{permission:this.#permission(operation)}),
success:text(successKey,number),
reloadDelay:settings.dispatchReloadDelay,
}));
actions.push(node);
};
if(active){
runAction(op.runCancel,text('runCancel'),'/cancel','runCancelled','runCancelConfirm');
}else{
runAction(op.runRerun,text('runRerun'),'/rerun','runRerunStarted');
if(FAILED_CONCLUSIONS.includes(conclusion)){
runAction(op.runRerunFailed,text('runRerunFailed'),'/rerun-failed-jobs','runRerunStarted');
}
}
const jobs=button(text('runJobs'),{small:true,label:text('runActionLabel',text('runJobs'),number)});
jobs.setAttribute('aria-expanded','false');
actions.push(jobs);
const actionsCell=element('td',[settings.classes.control],actions.flatMap((node,index)=>index?[' ',node]:[node]));
const row=element('tr',[],[runCell,commitCell,stateCell,whenCell,actionsCell]);
jobs.addEventListener('click',()=>this.#toggleJobs(row,jobs,id));
return row;
}
async #toggleJobs(row,toggle,id)
{
const next=row.nextElementSibling;
if(next?.classList.contains(settings.classes.githubDetails)){
next.remove();
toggle.setAttribute('aria-expanded','false');
return;
}
if(!this.#api||this.#busy){
return;
}
const cell=element('td',[],[element('span',['spinner','is-active']),text('jobsLoading')]);
cell.colSpan=row.cells.length;
const detailRow=element('tr',[settings.classes.githubDetails],[cell]);
row.after(detailRow);
toggle.setAttribute('aria-expanded','true');
try{
const jobs=(await this.#api.request('GET',GithubApi.repo('/actions/runs/'+encodeURIComponent(id)+'/jobs?per_page=30'),{permission:settings.permissions.actions})).data?.jobs??[];
const items=(Array.isArray(jobs)?jobs:[]).map((job)=>
{
const status=String(job.status??'');
const conclusion=String(job.conclusion??'');
const stateText=status==='completed'?label('runConclusions',conclusion):label('runStates',status);
const failedSteps=(Array.isArray(job.steps)?job.steps:[]).filter((step)=>FAILED_CONCLUSIONS.includes(String(step.conclusion??''))).map((step)=>String(step.name??''));
const item=element('li',[settings.classes.statePrefix+(conclusion==='success'?'ok':(FAILED_CONCLUSIONS.includes(conclusion)?'error':'skipped'))],[
job.html_url?externalLink(String(job.html_url),String(job.name??'')):String(job.name??''),
' – ',stateText,
failedSteps.length?description(text('jobFailedSteps',failedSteps.join(', '))):null,
]);
return item;
});
cell.replaceChildren(items.length?element('ul',[],items):text('jobsEmpty'));
}catch(error){
cell.replaceChildren(notice(settings.classes.noticeError,parts('jobsFailed',error instanceof ToolError?error.message:text('unexpectedError'))));
}
this.#renderAccount();
}
async #loadSecrets()
{
const data=(await this.#api.request('GET',GithubApi.repo('/actions/secrets?per_page=100'),{permission:settings.permissions.secrets})).data;
this.#data.secrets=Array.isArray(data?.secrets)?data.secrets:[];
this.#renderSecrets();
}
#renderSecrets()
{
const secrets=this.#data.secrets??[];
const op=settings.ops;
const byName=new Map(secrets.map((secret)=>[String(secret.name??''),secret]));
const expected=settings.secrets??[];
const names=[...expected.map((secret)=>secret.name),...[...byName.keys()].filter((name)=>!expected.some((secret)=>secret.name===name)).sort()];
const form=this.#valueForm(SECTIONS.SECRETS);
const head=element('tr',[],[text('columnName'),text('columnPurpose'),text('columnChanged'),text('columnActions')].map((caption)=>
{
const cell=element('th',[],[caption]);
cell.scope='col';
return cell;
}));
const body=element('tbody');
for(const name of names){
const secret=byName.get(name)??null;
const known=expected.find((item)=>item.name===name)??null;
const purpose=[known?known.description:text('secretCustom')];
let state='';
if(known&&!secret&&known.needed){
purpose.push(element('p',[settings.classes.warning],[text('secretMissing')]));
state=VALUE_STATES.ATTENTION;
}else if(known&&!secret){
purpose.push(description(text('secretNotNeeded')));
}else if(known&&!known.needed){
purpose.push(description(text('secretUnused')));
}
const nameCell=element('td',[settings.classes.state],[element('strong',[],[element('code',[],[name])])]);
if(secret||state){
nameCell.classList.add(settings.classes.statePrefix+(state||VALUE_STATES.ON));
}
const actions=[];
const edit=button(text(secret?'change':'set'),{small:true,label:text(secret?'changeLabel':'setLabel',name)});
edit.addEventListener('click',()=>form.fill(name,''));
actions.push(edit);
if(known?.wordpressValue){
const fromWordpress=button(text('secretFromWordpress'),{small:true,label:text('secretFromWordpressLabel',name)});
fromWordpress.addEventListener('click',()=>this.#saveSecret(name,known.wordpressValue));
actions.push(fromWordpress);
}
if(secret){
const remove=button(text('remove'),{small:true,label:text('removeLabel',name)});
remove.addEventListener('click',()=>this.#perform({
section:SECTIONS.SECRETS,
operation:op.secretDelete,
target:name,
confirmText:text(known?.needed?'secretDeleteNeededConfirm':'secretDeleteConfirm',name),
confirmLabel:text('remove'),
execute:()=>this.#api.request('DELETE',GithubApi.repo('/actions/secrets/'+encodeURIComponent(name)),{permission:this.#permission(op.secretDelete)}),
success:text('secretDeleted',name),
}));
actions.push(remove);
}
body.append(element('tr',[],[
nameCell,
element('td',[],purpose),
element('td',[],[secret?formatTime(secret.updated_at??secret.created_at)||'—':text('notSet')]),
element('td',[settings.classes.control],actions.flatMap((node,index)=>index?[' ',node]:[node])),
]));
}
const content=[];
if(names.length){
const table=element('table',[settings.classes.widefat,settings.classes.striped,settings.classes.zoneSettings],[element('thead',[],[head]),body]);
table.setAttribute('aria-labelledby',this.#headingId(SECTIONS.SECRETS));
content.push(table);
}else{
content.push(element('p',[],[text('secretsEmpty')]));
}
content.push(element('h3',[],[text('secretFormTitle')]),form.element);
this.#sections[SECTIONS.SECRETS].content.replaceChildren(...content);
}
async #saveSecret(name,value)
{
const op=settings.ops;
const problem=this.#nameProblem(name)??this.#valueProblem(value);
if(problem){
this.#setNotice(SECTIONS.SECRETS,settings.classes.noticeError,[problem]);
return false;
}
return this.#perform({
section:SECTIONS.SECRETS,
operation:op.secretSet,
target:name,
execute:async()=>
{
const key=(await this.#api.request('GET',GithubApi.repo('/actions/secrets/public-key'),{permission:this.#permission(op.secretSet)})).data;
if(typeof key?.key!=='string'||typeof key?.key_id!=='string'){
throw new ToolError(text('publicKeyInvalid'));
}
const sealed=await ajax({
action:settings.sealAction,
[settings.nonceName]:settings.sealNonce,
[settings.fields.key]:key.key,
[settings.fields.secret]:value,
},'sealFailed');
if(typeof sealed?.encrypted!=='string'){
throw new ToolError(text('sealFailed',text('invalidAjax')));
}
return this.#api.request('PUT',GithubApi.repo('/actions/secrets/'+encodeURIComponent(name)),{body:{encrypted_value:sealed.encrypted,key_id:key.key_id},permission:this.#permission(op.secretSet)});
},
success:(response)=>parts(response?.status===201?'secretCreated':'secretUpdated',name),
});
}
async #loadVariables()
{
const data=(await this.#api.request('GET',GithubApi.repo('/actions/variables?per_page=30'),{permission:settings.permissions.variables})).data;
this.#data.variables=Array.isArray(data?.variables)?data.variables:[];
this.#renderVariables();
}
#renderVariables()
{
const variables=this.#data.variables??[];
const op=settings.ops;
const form=this.#valueForm(SECTIONS.VARIABLES);
const content=[];
if(variables.length){
const head=element('tr',[],[text('columnName'),text('columnValue'),text('columnChanged'),text('columnActions')].map((caption)=>
{
const cell=element('th',[],[caption]);
cell.scope='col';
return cell;
}));
const body=element('tbody');
for(const variable of variables){
const name=String(variable.name??'');
const value=String(variable.value??'');
const obsolete=settings.obsoleteVariables.includes(name);
const nameCell=element('td',[settings.classes.state,settings.classes.statePrefix+(obsolete?VALUE_STATES.ATTENTION:VALUE_STATES.ON)],[element('strong',[],[element('code',[],[name])]),obsolete?element('p',[settings.classes.warning],[text('variableObsolete')]):null]);
const edit=button(text('change'),{small:true,label:text('changeLabel',name)});
edit.addEventListener('click',()=>form.fill(name,value));
const remove=button(text('remove'),{small:true,label:text('removeLabel',name)});
remove.addEventListener('click',()=>this.#perform({
section:SECTIONS.VARIABLES,
operation:op.variableDelete,
target:name,
confirmText:text('variableDeleteConfirm',name),
confirmLabel:text('remove'),
execute:()=>this.#api.request('DELETE',GithubApi.repo('/actions/variables/'+encodeURIComponent(name)),{permission:this.#permission(op.variableDelete)}),
success:text('variableDeleted',name),
}));
body.append(element('tr',[],[
nameCell,
element('td',[],[element('code',[],[value])]),
element('td',[],[formatTime(variable.updated_at??variable.created_at)||'—']),
element('td',[settings.classes.control],[edit,' ',remove]),
]));
}
const table=element('table',[settings.classes.widefat,settings.classes.striped,settings.classes.zoneSettings],[element('thead',[],[head]),body]);
table.setAttribute('aria-labelledby',this.#headingId(SECTIONS.VARIABLES));
content.push(table);
}else{
content.push(element('p',[],[text('variablesEmpty')]));
}
content.push(element('h3',[],[text('variableFormTitle')]),form.element);
this.#sections[SECTIONS.VARIABLES].content.replaceChildren(...content);
}
#saveVariable(name,value)
{
const op=settings.ops;
const problem=this.#nameProblem(name)??this.#valueProblem(value);
if(problem){
this.#setNotice(SECTIONS.VARIABLES,settings.classes.noticeError,[problem]);
return Promise.resolve(false);
}
const exists=(this.#data.variables??[]).some((variable)=>String(variable.name??'')===name);
return this.#perform({
section:SECTIONS.VARIABLES,
operation:op.variableSet,
target:name,
execute:()=>exists
?this.#api.request('PATCH',GithubApi.repo('/actions/variables/'+encodeURIComponent(name)),{body:{name,value},permission:this.#permission(op.variableSet)})
:this.#api.request('POST',GithubApi.repo('/actions/variables'),{body:{name,value},permission:this.#permission(op.variableSet)}),
success:text(exists?'variableUpdated':'variableCreated',name),
});
}
#nameProblem(name)
{
if(!new RegExp('^(?:'+settings.namePattern+')$').test(name)){
return text('invalidName');
}
if(name.startsWith(settings.reservedPrefix)){
return text('reservedName',settings.reservedPrefix);
}
return null;
}
#valueProblem(value)
{
if(value===''){
return text('valueEmpty');
}
if(byteLength(value)>settings.valueMaxBytes){
return text('valueTooLong',Math.round(settings.valueMaxBytes/1024));
}
return null;
}
#valueForm(section)
{
const secret=section===SECTIONS.SECRETS;
const prefix=ROOT_ID+'-'+section;
const nameInput=element('input',[settings.classes.regularText,settings.classes.code]);
nameInput.type='text';
nameInput.id=prefix+'-nazev';
nameInput.required=true;
nameInput.maxLength=100;
nameInput.spellcheck=false;
nameInput.autocomplete='off';
nameInput.setAttribute('autocapitalize','characters');
nameInput.addEventListener('input',()=>
{
const upper=nameInput.value.toUpperCase();
if(upper!==nameInput.value){
const{selectionStart,selectionEnd}=nameInput;
nameInput.value=upper;
nameInput.setSelectionRange(selectionStart,selectionEnd);
}
});
const valueInput=element('textarea',[settings.classes.largeText,settings.classes.code]);
valueInput.id=prefix+'-hodnota';
valueInput.rows=3;
valueInput.required=true;
valueInput.spellcheck=false;
valueInput.autocomplete='off';
const nameLabel=element('label',[],[text('columnName')]);
nameLabel.htmlFor=nameInput.id;
const valueLabel=element('label',[],[text(secret?'secretValue':'columnValue')]);
valueLabel.htmlFor=valueInput.id;
const save=button(text(secret?'secretSave':'variableSave'),{primary:true,submit:true});
const form=element('form',[settings.classes.githubForm],[
element('p',[],[nameLabel,element('br'),nameInput]),
element('p',[],[valueLabel,element('br'),valueInput]),
description(text(secret?'secretFormHint':'variableFormHint')),
element('p',[],[save]),
]);
form.addEventListener('submit',async(event)=>
{
event.preventDefault();
const name=nameInput.value.trim().toUpperCase();
const saved=secret?await this.#saveSecret(name,valueInput.value):await this.#saveVariable(name,valueInput.value);
if(saved&&secret){
valueInput.value='';
}
});
return{
element:form,
fill:(name,value)=>
{
nameInput.value=name;
valueInput.value=value;
form.scrollIntoView({block:'nearest'});
valueInput.focus();
},
};
}
}
const root=document.getElementById(ROOT_ID);
const settingsElement=document.getElementById(SETTINGS_ELEMENT_ID);
if(root&&settingsElement){
settings=JSON.parse(settingsElement.textContent??'{}');
new GithubTool(root).start();
}
