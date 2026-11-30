const SETTINGS_ELEMENT_ID='ddt-nastaveni-cloudflare-settings';
const ROOT_ID='ddt-nastaveni-cloudflare';
const ATTRIBUTES=Object.freeze({
RELOAD:'data-zone-settings-reload',
STATUS:'data-zone-settings-status',
ZONE:'data-zone-settings-zone',
NOTICE:'data-zone-settings-notice',
ROW:'data-zone-setting',
GROUP_LINK:'data-zone-settings-link',
LOG:'data-zone-settings-log',
});
const CONTROLS=Object.freeze({
TOGGLE:'toggle',
UNDER_ATTACK:'under-attack',
SELECT:'select',
ACTION:'action',
READ_ONLY:'read-only',
});
const VALUE_STATES=Object.freeze({ON:'on',OFF:'off',ATTENTION:'attention',UNKNOWN:'unknown'});
const TOKEN_MISSING_CODE='zone-token-missing';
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
constructor(message,code='')
{
super(message);
this.code=code;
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
const formatTime=function(date,options={dateStyle:'medium',timeStyle:'short'})
{
try{
return new Intl.DateTimeFormat(settings.locale,options).format(date);
}catch{
return date.toLocaleString();
}
};
const valueLabel=function(definition,value)
{
return definition.choices.find(([choice])=>choice===value)?.[1]??value;
};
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
throw new ToolError(text(errorKey,data?.data?.message??(response.ok?text('invalid'):text('http',response.status))));
}
return data.data;
};
const requestToken=async function(change=null)
{
const fields={action:settings.tokenAction,[settings.nonceName]:settings.tokenNonce};
if(change){
fields[settings.fields.zone]=change.zone;
fields[settings.fields.zoneName]=change.zoneName;
fields[settings.fields.setting]=change.setting;
fields[settings.fields.value]=change.value;
}
const data=await ajax(fields,'tokenRequest');
if(typeof data?.token!=='string'){
throw new ToolError(text('tokenRequest',text('invalid')));
}
return data;
};
const callApi=async function(method,token)
{
let response;
try{
response=await fetch(settings.endpoint,{
method,
headers:{Authorization:'Bearer '+token},
credentials:'omit',
referrerPolicy:'no-referrer',
cache:'no-store',
signal:AbortSignal.timeout(settings.timeout),
});
}catch(error){
throw new ToolError(error?.name==='TimeoutError'?text('timeout',Math.round(settings.timeout/1000)):text('network',settings.endpoint));
}
let data=null;
try{
data=await response.json();
}catch{
data=null;
}
if(!response.ok){
if(typeof data?.error==='string'){
throw new ToolError(codeText(data.error,String(data.message??'')),data.error);
}
throw new ToolError(response.status===404?text('notFound',settings.endpoint):text('http',response.status));
}
if(!data||typeof data!=='object'||Array.isArray(data)||data.version===undefined){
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
class ZoneSettingsTool{
#root;
#report=null;
#zoneId='';
#busy=false;
constructor(root)
{
this.#root=root;
this.#notices={report:element('div'),change:element('div')};
this.#find(ATTRIBUTES.NOTICE)?.append(this.#notices.report,this.#notices.change);
this.#find(ATTRIBUTES.RELOAD)?.addEventListener('click',()=>this.load());
root.addEventListener('click',(event)=>
{
const button=event.target instanceof Element?event.target.closest('button[data-value]'):null;
const row=button?.closest('['+ATTRIBUTES.ROW+']');
if(button&&row&&!this.#busy){
const select=row.querySelector('select');
this.change(row.getAttribute(ATTRIBUTES.ROW),button.dataset.value===''&&select?select.value:button.dataset.value);
}
});
root.addEventListener('change',(event)=>
{
if(event.target instanceof HTMLSelectElement&&event.target.closest('['+ATTRIBUTES.ROW+']')){
const apply=event.target.parentElement.querySelector('button');
if(apply){
apply.dataset.disabled=String(event.target.value===event.target.dataset.current);
apply.disabled=this.#busy||apply.dataset.disabled==='true';
}
}
});
}
#find(attribute)
{
return this.#root.querySelector('['+attribute+']');
}
#setStatus(content,spinning=false)
{
this.#find(ATTRIBUTES.STATUS)?.replaceChildren(...(spinning?[element('span',['spinner','is-active'])]:[]),...content);
}
#notices={};
#setNotice(area,type,content=[])
{
this.#notices[area]?.replaceChildren(...(type?[element('div',[settings.classes.notice,type,settings.classes.inline],[element('p',[],content)])]:[]));
}
#addNotice(area,type,content)
{
this.#notices[area]?.append(element('div',[settings.classes.notice,type,settings.classes.inline],[element('p',[],content)]));
}
#setBusy(busy)
{
this.#busy=busy;
for(const control of this.#root.querySelectorAll('button, select')){
if(control.hasAttribute(ATTRIBUTES.RELOAD)||control.closest('['+ATTRIBUTES.ROW+']')||control.closest('['+ATTRIBUTES.ZONE+']')){
control.disabled=busy||(control.dataset.disabled==='true');
}
}
}
#zone()
{
const items=this.#report?.cloudflare?.zones?.items??[];
return items.find((zone)=>zone.id===this.#zoneId)??items[0]??null;
}
#externalLink(url,label)
{
const link=element('a',[],[label,element('span',[settings.classes.screenReader],[' '+text('newTab')])]);
link.href=url;
link.target='_blank';
link.rel='noopener noreferrer';
return link;
}
#dashboardUrl(template,zone)
{
return zone?.name?template.replace(':zone',zone.name):template;
}
async load(keepChangeNotice=false)
{
if(this.#busy){
return;
}
if(!keepChangeNotice){
this.#setNotice('change',null);
}
this.#setBusy(true);
this.#setStatus([text('loading')],true);
try{
const{token}=await requestToken();
this.#report=await callApi('GET',token);
ajax({action:settings.stateAction,[settings.nonceName]:settings.stateNonce,[settings.fields.report]:JSON.stringify(this.#report)},'loadFailed')
.catch((error)=>console.warn('Nastavení Cloudflare: stav pro nástěnku se neuložil –',error?.message??error));
this.#render();
this.#setStatus([text('loaded',formatTime(new Date(),{timeStyle:'short'}))]);
}catch(error){
if(!(error instanceof ToolError)){
console.error(error);
}
this.#report=null;
this.#render();
this.#setNotice('report',settings.classes.noticeError,parts('loadFailed',error instanceof ToolError?error.message:text('unexpectedError')));
this.#setStatus([]);
}finally{
this.#setBusy(false);
}
}
#render()
{
const cloudflare=this.#report?.cloudflare??null;
const zones=cloudflare?.zones?.items??[];
if(!zones.some((zone)=>zone.id===this.#zoneId)){
this.#zoneId=zones[0]?.id??'';
}
const zone=this.#zone();
this.#setNotice('report',null);
if(cloudflare?.error){
const content=[codeText(cloudflare.error.code,cloudflare.error.message)];
if(cloudflare.error.code===TOKEN_MISSING_CODE){
const guide=element('a',[],[text('guideLink')]);
guide.href=settings.guideUrl;
content.push(' ',guide);
}
this.#setNotice('report',settings.classes.noticeError,content);
}
this.#renderZone(zones,zone,cloudflare);
for(const link of this.#root.querySelectorAll('['+ATTRIBUTES.GROUP_LINK+']')){
link.href=this.#dashboardUrl(link.getAttribute(ATTRIBUTES.GROUP_LINK),zone);
}
for(const row of this.#root.querySelectorAll('tr['+ATTRIBUTES.ROW+']')){
const id=row.getAttribute(ATTRIBUTES.ROW);
const definition=settings.definitions[id];
const state=zone?.values?.[id]??null;
if(definition){
this.#renderRow(row,id,definition,state,zone);
}
}
}
#renderZone(zones,zone,cloudflare)
{
const container=this.#find(ATTRIBUTES.ZONE);
if(!container){
return;
}
container.replaceChildren();
if(!zone){
return;
}
if(zones.length>1){
const select=element('select');
select.id=ROOT_ID+'-zona';
for(const item of zones){
const option=element('option',[],[item.name??item.id]);
option.value=item.id;
option.selected=item.id===zone.id;
select.append(option);
}
select.addEventListener('change',()=>
{
this.#zoneId=select.value;
this.#render();
});
const label=element('label',[],[text('zoneSelect'),' ']);
label.htmlFor=select.id;
container.append(element('p',[],[label,select]));
}
const summary=zone.name
?parts('zoneSummary',zone.name,zone.plan??'?',zone.status??'?')
:parts('zoneUnknown',zone.id);
const lines=[element('p',[],[...summary,' ',this.#externalLink(this.#dashboardUrl(settings.zoneLink,zone),text('zoneLink'))])];
if(zone.domains?.length){
lines.push(element('p',[],parts('zoneDomains',zone.domains.join(', '))));
}
if(zone.paused){
lines.push(element('div',[settings.classes.notice,settings.classes.noticeWarning,settings.classes.inline],[element('p',[],parts('zonePaused'))]));
}
if(cloudflare?.zones?.external?.length){
lines.push(element('p',[],parts('zoneExternal',cloudflare.zones.external.join(', '))));
}
if(cloudflare?.zones?.skipped){
lines.push(element('p',[],parts('zoneSkipped',cloudflare.zones.skipped)));
}
if(Number.isInteger(zone.customRules?.total)){
lines.push(element('p',[],parts('customRules',zone.customRules.total)));
}
container.append(...lines);
}
#restoreLevel(zone)
{
return settings.restoreLevels?.[zone?.id??'']??settings.defaultRestoreLevel;
}
#renderRow(row,id,definition,state,zone)
{
const stateCell=row.cells[1];
const controlCell=row.cells[2];
const prefix=settings.classes.statePrefix;
stateCell.className=settings.classes.state;
controlCell.replaceChildren();
if(!state){
stateCell.replaceChildren('—');
return;
}
if(state.error){
stateCell.classList.add(prefix+VALUE_STATES.UNKNOWN);
stateCell.replaceChildren(text('unavailable',codeText(state.error.code,state.error.message)));
return;
}
const value=String(state.value??'');
const details=[];
let label=valueLabel(definition,value);
let valueState=VALUE_STATES.OFF;
if(definition.control===CONTROLS.ACTION){
label='—';
}else if(definition.control===CONTROLS.UNDER_ATTACK){
if(value!==definition.onValue){
label=text('underAttackOff',valueLabel(definition,value));
}
}
if(definition.attention.includes(value)){
valueState=VALUE_STATES.ATTENTION;
}else if(value===definition.onValue||(definition.control===CONTROLS.SELECT&&value!=='')||definition.control===CONTROLS.READ_ONLY){
valueState=VALUE_STATES.ON;
}
if(definition.control!==CONTROLS.ACTION){
stateCell.classList.add(prefix+valueState);
}
if(Number.isFinite(state.timeRemaining)&&state.timeRemaining>0&&value===definition.onValue){
details.push(text('timeRemaining',Math.ceil(state.timeRemaining/60)));
}
if(definition.recommended!==null&&definition.recommended!==undefined&&value!==definition.recommended){
details.push(text('recommended',valueLabel(definition,definition.recommended)));
}
if(state.exists===false){
details.push(text('ruleMissing'));
}
if(state.customized){
details.push(text('ruleCustomized'));
}
if(state.modifiedOn){
const modified=new Date(state.modifiedOn);
if(!Number.isNaN(modified.getTime())){
details.push(text('modifiedOn',formatTime(modified)));
}
}
stateCell.replaceChildren(element('strong',[],[label]),...(details.length?[element('p',[settings.classes.description],[details.join(' · ')])]:[]));
if(definition.control===CONTROLS.READ_ONLY){
controlCell.append(element('p',[settings.classes.description],[text('readOnly')]));
return;
}
if(state.editable===false){
controlCell.append(element('p',[settings.classes.description],[text('notEditable')]));
return;
}
const button=(caption,target,accessibleLabel,primary=false)=>
{
const node=element('button',primary?[settings.classes.button,settings.classes.buttonPrimary]:[settings.classes.button],[caption]);
node.type='button';
node.dataset.value=target;
node.setAttribute('aria-label',accessibleLabel);
node.disabled=this.#busy;
return node;
};
switch(definition.control){
case CONTROLS.TOGGLE:
controlCell.append(value===definition.onValue
?button(text('turnOff'),definition.offValue,text('turnOffLabel',definition.label))
:button(text('turnOn'),definition.onValue,text('turnOnLabel',definition.label)));
break;
case CONTROLS.UNDER_ATTACK:
if(value===definition.onValue){
const restore=this.#restoreLevel(zone);
controlCell.append(button(text('turnOff'),restore,text('turnOffLabel',definition.label),true),element('p',[settings.classes.description],[text('restoreLevel',valueLabel(definition,restore))]));
}else{
controlCell.append(button(text('turnOn'),definition.onValue,text('turnOnLabel',definition.label)));
}
break;
case CONTROLS.SELECT:{
const select=element('select');
select.setAttribute('aria-label',definition.label);
select.dataset.current=value;
select.disabled=this.#busy;
if(!definition.choices.some(([choice])=>choice===value)&&value!==''){
select.append(element('option',[],[value]));
}
for(const[choice,choiceLabel]of definition.choices){
const option=element('option',[],[choiceLabel]);
option.value=choice;
option.selected=choice===value;
select.append(option);
}
const apply=button(text('apply'),'',text('applyLabel',definition.label));
apply.dataset.disabled='true';
apply.disabled=true;
controlCell.append(select,' ',apply);
break;
}
case CONTROLS.ACTION:
controlCell.append(button(text('purge'),definition.onValue,definition.label));
break;
}
}
async change(id,value)
{
const definition=settings.definitions[id];
const zone=this.#zone();
if(!definition||!zone||this.#busy){
return;
}
const confirmText=definition.confirm?.[value];
if(confirmText){
let confirmed=false;
try{
const actionLabel=definition.control===CONTROLS.ACTION?text('purge'):(definition.control===CONTROLS.SELECT?text('apply'):text('turnOn'));
confirmed=await confirmDialog(text('confirmTitle',definition.label),confirmText,actionLabel);
}catch(error){
console.error(error);
this.#setNotice('change',settings.classes.noticeError,parts('dialogsUnavailable'));
return;
}
if(!confirmed){
return;
}
}
this.#setBusy(true);
this.#setNotice('change',null);
this.#setStatus([text('changing')],true);
let logId='';
let succeeded=false;
try{
const issued=await requestToken({zone:zone.id,zoneName:zone.name??'',setting:id,value});
logId=String(issued.id??'');
this.#addLogRow(issued.entry);
let data;
try{
data=await callApi('POST',issued.token);
}catch(error){
await this.#finishLog(logId,settings.logStates.error,'','',error instanceof ToolError?error.message:String(error?.message??error));
throw error;
}
const result=data.result??{};
succeeded=true;
if(definition.control===CONTROLS.UNDER_ATTACK&&value===definition.onValue&&result.before&&result.before!==definition.onValue){
settings.restoreLevels={...settings.restoreLevels,[zone.id]:result.before};
}
this.#setNotice('change',settings.classes.noticeSuccess,definition.control===CONTROLS.ACTION
?parts('purged')
:parts('changed',definition.label,valueLabel(definition,String(result.after??value))));
await this.#finishLog(logId,settings.logStates.ok,String(result.before??''),String(result.after??''),'');
}catch(error){
if(!(error instanceof ToolError)){
console.error(error);
}
if(!succeeded){
this.#setNotice('change',settings.classes.noticeError,parts('changeFailed',error instanceof ToolError?error.message:text('unexpectedError')));
}
}finally{
this.#setBusy(false);
this.#setStatus([]);
}
await this.load(true);
}
async #finishLog(id,state,before,after,message)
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
[settings.fields.before]:before,
[settings.fields.after]:after,
[settings.fields.message]:message,
},'logFailed');
this.#addLogRow(data?.entry);
}catch(error){
this.#addNotice('change',settings.classes.noticeWarning,[error instanceof ToolError?error.message:String(error)]);
}
}
#addLogRow(entry)
{
const body=this.#find(ATTRIBUTES.LOG);
if(!body||!entry?.id){
return;
}
const change=entry.action
?entry.label
:(entry.before!==''?text('logChange',entry.label,entry.before,entry.value):text('logChangeTo',entry.label,entry.value));
const results={ok:text('logOk'),error:text('logError',entry.message),unknown:text('logUnknown')};
const row=element('tr',[],[entry.time,entry.user,entry.zone,change,results[entry.state]??text('logPending')].map((value)=>element('td',[],[String(value??'')])));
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
}
const root=document.getElementById(ROOT_ID);
const settingsElement=document.getElementById(SETTINGS_ELEMENT_ID);
if(root&&settingsElement){
settings=JSON.parse(settingsElement.textContent??'{}');
new ZoneSettingsTool(root).load();
}
