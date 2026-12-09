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
WIDE:'data-zone-setting-wide',
});
const CONTROLS=Object.freeze({
TOGGLE:'toggle',
UNDER_ATTACK:'under-attack',
SELECT:'select',
ACTION:'action',
READ_ONLY:'read-only',
RATE_LIMIT:'rate-limit',
HSTS:'hsts',
FRAME_ANCESTORS:'frame-ancestors',
PERMISSIONS_POLICY:'permissions-policy',
});
const HEADER_CONTROLS=Object.freeze([CONTROLS.HSTS,CONTROLS.FRAME_ANCESTORS,CONTROLS.PERMISSIONS_POLICY]);
const FORM_ATTRIBUTE='data-setting-form';
const HSTS_PATTERN=/^max-age=(0|[1-9]\d{0,8})(; includeSubDomains)?(; preload)?$/;
const HEADER_CUSTOM='custom';
const ALWAYS_USE_HTTPS_SETTING='always_use_https';
const SPACES=/[\t\n\v\f\r ]+/g;
const REDIRECT_SETTING='pages_dev_redirect';
const RATE_LIMIT_ALL_PATHS='api';
const RATE_LIMIT_PATTERN=/^([a-z]+(?:,[a-z]+)*);([1-9]\d{0,5});(\d{1,5});(\d{1,5})$/;
const RATE_LIMIT_FORM_ATTRIBUTE='data-rate-limit';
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
const formatNumber=function(number)
{
try{
return new Intl.NumberFormat(settings.locale).format(number);
}catch{
return String(number);
}
};
const rateLimitConfig=function(options,value)
{
const match=RATE_LIMIT_PATTERN.exec(String(value??''));
if(!match||!options){
return null;
}
const paths=match[1].split(',');
const config={paths,requests:Number(match[2]),period:match[3],timeout:match[4]};
const valid=options.pathSets.some((set)=>set.join(',')===paths.join(','))
&&config.requests<=options.maxRequests
&&options.periods.some(([seconds])=>seconds===config.period)
&&options.timeouts.some(([seconds])=>seconds===config.timeout);
return valid?config:null;
};
const rateLimitLabel=function(definition,value)
{
const options=definition.rateLimit;
const config=rateLimitConfig(options,value);
if(!config){
return null;
}
const paths=new Map(options.paths);
const duration=(pairs,seconds)=>pairs.find(([choice])=>choice===seconds)?.[1]??seconds+' s';
return text('rateLimitValue',config.paths.map((path)=>paths.get(path)??path).join(' + '),formatNumber(config.requests),duration(options.periods,config.period),duration(options.timeouts,config.timeout));
};
const valueLabel=function(definition,value)
{
const label=definition.choices.find(([choice])=>choice===value)?.[1];
if(label===undefined&&definition.control===CONTROLS.RATE_LIMIT){
return rateLimitLabel(definition,value)??value;
}
return label??value;
};
const hstsConfig=function(options,value)
{
const match=HSTS_PATTERN.exec(String(value??''));
if(!match||!options){
return null;
}
const config={maxAge:Number(match[1]),includeSubdomains:Boolean(match[2]),preload:Boolean(match[3])};
const allowed=options.maxAges.some(([seconds])=>Number(seconds)===config.maxAge)&&(!config.preload||(config.includeSubdomains&&config.maxAge>=options.preloadMinAge));
return allowed?config:null;
};
const hstsValue=(options,config)=>options.maxAge+config.maxAge+(config.includeSubdomains?options.subdomains:'')+(config.preload?options.preload:'');
const parseFrameAncestors=function(options,input)
{
const value=String(input??'').replace(SPACES,' ').replace(/^ | $/g,'');
if(value===options.none){
return{value};
}
if(value===''){
return{error:text('frameAncestorsEmpty')};
}
if(value.length>options.maxLength){
return{error:text('headerTooLong',formatNumber(options.maxLength))};
}
const pattern=new RegExp('^(?:'+options.sourceRegex+')$','i');
const seen=new Set();
for(const source of value.split(' ')){
const key=source.toLowerCase();
if(key===options.none){
return{error:text('frameAncestorsNone')};
}
if(!pattern.test(source)){
return{error:text('frameAncestorsBadSource',source)};
}
if(seen.has(key)){
return{error:text('frameAncestorsDuplicate',source)};
}
seen.add(key);
}
return{value};
};
const normalizePermissions=(options,input)=>String(input??'').split(',')
.map((member)=>member.replace(/^[\t\n\v\f\r ]+|[\t\n\v\f\r ]+$/g,'').replace(/\([\t\n\v\f\r ]+/g,'(').replace(/[\t\n\v\f\r ]+\)/g,')').replace(SPACES,' '))
.filter((member)=>member!=='')
.join(options.separator);
const parsePermissions=function(options,input)
{
const value=normalizePermissions(options,input);
if(value===''){
return{error:text('permissionsEmpty')};
}
if(value.length>options.maxLength){
return{error:text('headerTooLong',formatNumber(options.maxLength))};
}
const pattern=new RegExp('^'+options.memberRegex+'$');
const members=[];
for(const member of value.split(options.separator)){
const match=pattern.exec(member);
if(!match){
return{error:text('permissionsBadMember',member)};
}
if(members.some(([feature])=>feature===match[1])){
return{error:text('permissionsDuplicate',match[1])};
}
members.push([match[1],member.slice(match[1].length+1)]);
}
return{value,members};
};
const blockedFeatures=(options,members)=>options.used
.filter(([feature])=>members.some(([name,allowlist])=>name===feature&&allowlist!=='*'&&!allowlist.slice(1,-1).split(' ').includes('self')))
.map(([,label])=>label);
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
if(change.replace){
fields[settings.fields.replace]=change.replace.id;
fields[settings.fields.replaceName]=change.replace.name;
}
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
form.append(...[message].flat().map((paragraph)=>element('p',[],[paragraph])),element('p',[settings.classes.dialogButtons],[confirmButton,cancelButton]));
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
#forms=new WeakMap();
#detailsOpen=new Map();
constructor(root)
{
this.#root=root;
this.#notices={report:element('div'),change:element('div')};
this.#find(ATTRIBUTES.NOTICE)?.append(this.#notices.report,this.#notices.change);
this.#find(ATTRIBUTES.RELOAD)?.addEventListener('click',()=>this.load());
root.addEventListener('click',(event)=>
{
const button=event.target instanceof Element?event.target.closest('button[data-value]'):null;
const row=button?.closest('['+ATTRIBUTES.ROW+'], ['+ATTRIBUTES.WIDE+']');
if(button&&row&&!this.#busy){
const id=row.getAttribute(ATTRIBUTES.ROW)??row.getAttribute(ATTRIBUTES.WIDE);
if(settings.definitions[id]?.control===CONTROLS.RATE_LIMIT&&button.dataset.value===''){
this.#applyRateLimitForm(row,id);
return;
}
if(HEADER_CONTROLS.includes(settings.definitions[id]?.control)&&button.dataset.value===''){
this.#applyHeaderForm(row,id);
return;
}
const select=row.querySelector('select');
this.change(id,button.dataset.value===''&&select?select.value:button.dataset.value);
}
});
root.addEventListener('change',(event)=>
{
const rateLimitForm=event.target instanceof HTMLInputElement?event.target.closest('['+RATE_LIMIT_FORM_ATTRIBUTE+']'):null;
if(rateLimitForm&&event.target.value===RATE_LIMIT_ALL_PATHS){
this.#syncRateLimitPaths(rateLimitForm);
return;
}
if(event.target instanceof HTMLSelectElement&&event.target.closest('['+ATTRIBUTES.ROW+']')&&!event.target.closest('['+RATE_LIMIT_FORM_ATTRIBUTE+'], ['+FORM_ATTRIBUTE+']')){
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
for(const control of this.#root.querySelectorAll('button, select, input')){
if(control.hasAttribute(ATTRIBUTES.RELOAD)||control.closest('['+ATTRIBUTES.ROW+'], ['+ATTRIBUTES.WIDE+']')||control.closest('['+ATTRIBUTES.ZONE+']')){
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
const wide=this.#wideRow(id);
if(wide){
wide.hidden=true;
wide.cells[0]?.replaceChildren();
}
if(!state){
stateCell.replaceChildren('—');
return;
}
if(state.error){
stateCell.classList.add(prefix+VALUE_STATES.UNKNOWN);
stateCell.replaceChildren(text('unavailable',codeText(state.error.code,state.error.message)));
if(id===REDIRECT_SETTING){
stateCell.append(element('p',[settings.classes.description],[text('redirectPermission')]));
}else if([CONTROLS.FRAME_ANCESTORS,CONTROLS.PERMISSIONS_POLICY].includes(definition.control)){
stateCell.append(element('p',[settings.classes.description],[text('headerPermission')]));
}
return;
}
const value=String(state.value??'');
const details=[];
const notes=[];
const header=HEADER_CONTROLS.includes(definition.control);
const hsts=definition.control===CONTROLS.HSTS?hstsConfig(definition.hsts,value):null;
let label=valueLabel(definition,value);
let valueState=VALUE_STATES.OFF;
if(definition.control===CONTROLS.ACTION){
label='—';
}else if(definition.control===CONTROLS.UNDER_ATTACK){
if(value!==definition.onValue){
label=text('underAttackOff',valueLabel(definition,value));
}
}else if(header&&value!==definition.offValue&&value!==HEADER_CUSTOM){
label=this.#headerCode(definition,value);
}
if(definition.attention.includes(value)){
valueState=VALUE_STATES.ATTENTION;
}else if(value===definition.onValue||(definition.control===CONTROLS.SELECT&&value!=='')||definition.control===CONTROLS.READ_ONLY||(definition.control===CONTROLS.RATE_LIMIT&&value!==definition.offValue)
||(header&&value!==definition.offValue&&hsts?.maxAge!==0)){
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
if(state.exists===false&&id!==REDIRECT_SETTING){
details.push(text('ruleMissing'));
}
if(state.customized&&header){
details.push(text('headerCustomized',state.raw??'—'));
}else if(state.customized&&!state.missingPaths?.length){
details.push(text(definition.control===CONTROLS.RATE_LIMIT?'rateLimitCustomized':'ruleCustomized'));
}
if(hsts){
details.push(hsts.maxAge===0?text('hstsZero'):text('hstsDuration',definition.hsts.maxAges.find(([seconds])=>Number(seconds)===hsts.maxAge)?.[1]??hsts.maxAge+' s'));
if(hsts.maxAge>0&&zone?.values?.[ALWAYS_USE_HTTPS_SETTING]?.value===settings.definitions[ALWAYS_USE_HTTPS_SETTING]?.offValue){
notes.push(text('hstsNoRedirect'));
}
}
if(definition.control===CONTROLS.HSTS&&state.nosniff){
notes.push(text('hstsNosniff'));
}
if(definition.control===CONTROLS.PERMISSIONS_POLICY&&value!==definition.offValue&&value!==HEADER_CUSTOM){
details.push(text('permissionsCount',parsePermissions(definition.permissionsPolicy,value).members?.length??'?'));
}
if(header&&state.others?.length){
notes.push(text('headerOthers',state.others.map((other)=>text('headerOther',other.description||other.id,other.operation)+(other.enabled?'':' – '+text('rateLimitOtherDisabled'))).join('; ')));
}
if(id===REDIRECT_SETTING){
if(state.target&&value===definition.onValue){
details.push(text('redirectTarget',state.target));
}
if(state.outdated){
details.push(text('redirectOutdated',state.expectedTarget??''));
}
if(state.missingPaths?.length){
notes.push(text('redirectMissingPaths',state.missingPaths.join(', ')));
}
}
if(definition.control===CONTROLS.RATE_LIMIT&&state.others?.length){
details.push(text('rateLimitOthers',state.others.map((other)=>text('rateLimitOther',other.description||other.id,other.expression)+(other.enabled?'':' – '+text('rateLimitOtherDisabled'))).join('; ')));
}
if(state.modifiedOn){
const modified=new Date(state.modifiedOn);
if(!Number.isNaN(modified.getTime())){
details.push(text('modifiedOn',formatTime(modified)));
}
}
stateCell.replaceChildren(element('strong',[],[label]),...(details.length?[element('p',[settings.classes.description],[details.join(' · ')])]:[]),...notes.map((note)=>element('p',[settings.classes.description],[note])));
if(definition.control===CONTROLS.READ_ONLY){
controlCell.append(element('p',[settings.classes.description],[text('readOnly')]));
return;
}
if(state.editable===false&&id!==REDIRECT_SETTING){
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
if(id===REDIRECT_SETTING){
this.#renderRedirectControl(controlCell,definition,state,value,button);
break;
}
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
case CONTROLS.RATE_LIMIT:
this.#renderRateLimitForm(controlCell,definition,state,value,button,zone);
break;
case CONTROLS.HSTS:
this.#renderHstsForm(controlCell,id,definition,state,value,button);
break;
case CONTROLS.FRAME_ANCESTORS:
this.#renderFrameAncestorsForm(controlCell,id,definition,state,value,button);
break;
case CONTROLS.PERMISSIONS_POLICY:
controlCell.append(element('p',[settings.classes.description],[text('permissionsBelow')]));
this.#renderPermissionsForm(wide,id,definition,state,value,button);
break;
}
}
#wideRow(id)
{
return[...this.#root.querySelectorAll('tr['+ATTRIBUTES.WIDE+']')].find((row)=>row.getAttribute(ATTRIBUTES.WIDE)===id)??null;
}
#headerCode(definition,value)
{
return element('code',[],[definition.header+': '+definition.headerPrefix+value]);
}
#headerForm(id,definition,value,button,{fields,compose,sync=null,after=null})
{
const form=element('div',[settings.classes.settingForm],fields);
form.setAttribute(FORM_ATTRIBUTE,id);
const preview=element('p',[settings.classes.headerPreview]);
const notes=element('div');
const apply=button(text('apply'),'',text('applyLabel',definition.label),true);
const actions=element('p',[],[apply]);
if(value!==definition.offValue){
actions.append(' ',button(text('turnOff'),definition.offValue,text('turnOffLabel',definition.label)));
}
form.append(preview,notes,actions);
const update=()=>
{
sync?.();
const result=compose();
if(result.error!==undefined){
preview.dataset.invalid='';
preview.replaceChildren(text('headerInvalid',result.error));
}else{
delete preview.dataset.invalid;
preview.replaceChildren(text('headerPreview'),' ',this.#headerCode(definition,result.value));
}
notes.replaceChildren(...(after?.(result)??[]));
apply.dataset.disabled=String(result.value===value);
apply.disabled=this.#busy||apply.dataset.disabled==='true';
};
form.addEventListener('input',update);
form.addEventListener('change',update);
this.#forms.set(form,compose);
update();
return form;
}
#checkbox(field,key,checked)
{
const input=element('input');
input.type='checkbox';
input.dataset.field=field;
input.checked=checked;
input.disabled=this.#busy;
return[input,element('div',[],[element('label',[],[input,' ',text(key)])])];
}
#renderHstsForm(cell,id,definition,state,value,button)
{
const options=definition.hsts;
const fromZone=state.config?.maxAge>0?hstsConfig(options,hstsValue(options,state.config)):null;
const initial=hstsConfig(options,value)??fromZone??hstsConfig(options,options.default);
const idPrefix=ROOT_ID+'-hsts-';
const maxAge=element('select');
maxAge.id=idPrefix+'max-age';
maxAge.dataset.field='maxAge';
maxAge.disabled=this.#busy;
for(const[seconds,ageLabel]of options.maxAges){
const option=element('option',[],[ageLabel]);
option.value=seconds;
option.selected=Number(seconds)===initial?.maxAge;
maxAge.append(option);
}
const maxAgeLabel=element('label',[],[text('hstsMaxAge')]);
maxAgeLabel.htmlFor=maxAge.id;
const[subdomains,subdomainsRow]=this.#checkbox('subdomains','hstsSubdomains',initial?.includeSubdomains??false);
const[preload,preloadRow]=this.#checkbox('preload','hstsPreload',initial?.preload??false);
const hint=element('p',[settings.classes.description],[text('hstsPreloadHint')]);
hint.id=idPrefix+'preload-hint';
preload.setAttribute('aria-describedby',hint.id);
cell.append(this.#headerForm(id,definition,value,button,{
fields:[element('p',[],[maxAgeLabel,' ',maxAge]),subdomainsRow,preloadRow,hint],
sync:()=>
{
const allowed=subdomains.checked&&Number(maxAge.value)>=options.preloadMinAge;
if(!allowed){
preload.checked=false;
}
preload.dataset.disabled=String(!allowed);
preload.disabled=this.#busy||!allowed;
hint.hidden=allowed;
},
compose:()=>
{
const composed=hstsValue(options,{maxAge:Number(maxAge.value),includeSubdomains:subdomains.checked,preload:preload.checked});
return hstsConfig(options,composed)?{value:composed}:{error:composed};
},
}));
}
#renderFrameAncestorsForm(cell,id,definition,state,value,button)
{
const options=definition.frameAncestors;
const current=parseFrameAncestors(options,value).value??state.config??options.default;
const name=ROOT_ID+'-frame-ancestors';
const preset=options.presets.some(([choice])=>choice===current);
const radio=(choice,checked)=>
{
const input=element('input');
input.type='radio';
input.name=name;
input.value=choice;
input.checked=checked;
input.disabled=this.#busy;
return input;
};
const fieldset=element('fieldset',[],[element('legend',[],[text('frameAncestorsLegend')])]);
for(const[choice,choiceLabel]of options.presets){
fieldset.append(element('div',[],[element('label',[],[radio(choice,choice===current),' ',choiceLabel])]));
}
const customRadio=radio('',!preset);
const custom=element('input',[settings.classes.regularText]);
custom.type='text';
custom.id=name+'-custom';
custom.dataset.field='custom';
custom.value=preset?'':current;
custom.spellcheck=false;
custom.autocomplete='off';
custom.disabled=this.#busy;
custom.setAttribute('aria-label',text('frameAncestorsCustomLabel'));
const hint=element('p',[settings.classes.description],[text('frameAncestorsHint')]);
hint.id=name+'-hint';
custom.setAttribute('aria-describedby',hint.id);
custom.addEventListener('input',()=>
{
customRadio.checked=true;
});
fieldset.append(element('div',[],[element('label',[],[customRadio,' ',text('frameAncestorsCustom')]),' ',custom]),hint);
cell.append(this.#headerForm(id,definition,value,button,{
fields:[fieldset],
compose:()=>
{
const checked=fieldset.querySelector('input[type="radio"]:checked');
return parseFrameAncestors(options,checked&&checked.value!==''?checked.value:custom.value);
},
}));
}
#renderPermissionsForm(wide,id,definition,state,value,button)
{
const cell=wide?.cells[0];
if(!cell){
return;
}
const options=definition.permissionsPolicy;
const allowlists=options.allowlists.map(([choice])=>choice).filter((choice)=>choice!=='');
const initial=parsePermissions(options,value).members??(state.config?parsePermissions(options,state.config).members:null)??Object.entries(options.recommended);
const idPrefix=ROOT_ID+'-permissions-';
const selects=new Map();
const summary=element('summary');
const details=element('details',[],[summary]);
details.open=this.#detailsOpen.get(id)??!state.exists;
this.#detailsOpen.set(id,details.open);
details.addEventListener('toggle',()=>this.#detailsOpen.set(id,details.open));
for(const group of options.groups){
const fieldset=element('fieldset',[settings.classes.permissions],[element('legend',[],[group.title])]);
for(const[feature,featureLabel]of group.features){
const select=element('select');
select.id=idPrefix+feature;
select.dataset.feature=feature;
select.disabled=this.#busy;
for(const[choice,choiceLabel]of options.allowlists){
const option=element('option',[],[choiceLabel]);
option.value=choice;
select.append(option);
}
const label=element('label',[],[text('permissionsFeature',featureLabel,feature)]);
label.htmlFor=select.id;
fieldset.append(label,select);
selects.set(feature,select);
}
details.append(fieldset);
}
const extra=element('input',[settings.classes.largeText]);
extra.type='text';
extra.id=idPrefix+'extra';
extra.dataset.field='extra';
extra.spellcheck=false;
extra.autocomplete='off';
extra.disabled=this.#busy;
const extraLabel=element('label',[],[text('permissionsExtra')]);
extraLabel.htmlFor=extra.id;
const extraHint=element('p',[settings.classes.description],[text('permissionsExtraHint')]);
extraHint.id=idPrefix+'extra-hint';
extra.setAttribute('aria-describedby',extraHint.id);
details.append(element('p',[],[extraLabel,element('br'),extra]),extraHint);
const fill=(members)=>
{
const rest=[];
for(const select of selects.values()){
select.value='';
}
for(const[feature,allowlist]of members){
const select=selects.get(feature);
if(select&&select.value===''&&allowlists.includes(allowlist)){
select.value=allowlist;
}else{
rest.push(feature+'='+allowlist);
}
}
extra.value=rest.join(options.separator);
};
fill(initial);
const recommended=element('button',[settings.classes.button],[text('permissionsRecommended')]);
recommended.type='button';
recommended.disabled=this.#busy;
recommended.setAttribute('aria-label',text('permissionsRecommendedLabel'));
const form=this.#headerForm(id,definition,value,button,{
fields:[details,element('p',[],[recommended])],
compose:()=>parsePermissions(options,[...[...selects].filter(([,select])=>select.value!=='').map(([feature,select])=>feature+'='+select.value),extra.value].join(',')),
after:(result)=>
{
summary.replaceChildren(text('permissionsSummary',result.members?.length??[...selects.values()].filter((select)=>select.value!=='').length));
const blocked=result.members?blockedFeatures(options,result.members):[];
return blocked.length?[element('p',[settings.classes.description],[text('permissionsBlocked',blocked.join(', '))])]:[];
},
});
recommended.addEventListener('click',()=>
{
if(!this.#busy){
fill(Object.entries(options.recommended));
form.dispatchEvent(new Event('change'));
}
});
cell.replaceChildren(form);
wide.hidden=false;
}
#applyHeaderForm(row,id)
{
const form=row.querySelector('['+FORM_ATTRIBUTE+']');
const compose=form?this.#forms.get(form):null;
if(!compose){
return;
}
const result=compose();
if(result.error!==undefined){
this.#setNotice('change',settings.classes.noticeError,parts('headerInvalid',result.error));
return;
}
this.change(id,result.value);
}
#headerConfirm(id,definition,value,zone)
{
const currentValue=String(zone?.values?.[id]?.value??'');
const messages=[];
if(definition.control===CONTROLS.HSTS){
const next=hstsConfig(definition.hsts,value);
const current=hstsConfig(definition.hsts,currentValue);
const active=Boolean(current&&current.maxAge>0);
if(next&&next.maxAge>0){
if(!active){
messages.push(text('hstsConfirmEnable'));
}
if(next.includeSubdomains&&!(active&&current.includeSubdomains)){
messages.push(text('hstsConfirmSubdomains'));
}
if(next.preload&&!(active&&current.preload)){
messages.push(text('hstsConfirmPreload'));
}
}
}else if(definition.control===CONTROLS.PERMISSIONS_POLICY){
const options=definition.permissionsPolicy;
const next=parsePermissions(options,value).members;
const current=currentValue!==definition.offValue?parsePermissions(options,currentValue).members??[]:[];
const before=blockedFeatures(options,current);
const blocked=next?blockedFeatures(options,next).filter((label)=>!before.includes(label)):[];
if(blocked.length){
messages.push(text('permissionsConfirm',blocked.join(', ')));
}
}
return messages.length?messages:null;
}
#renderRedirectControl(cell,definition,state,value,button)
{
const on=value===definition.onValue;
if(on){
cell.append(button(text('turnOff'),definition.offValue,text('turnOffLabel',definition.label)));
}
const reason=definition.blocked??(state.editable===false?text('redirectNoSite',settings.redirectTarget??''):null);
if(reason){
cell.append(element('p',[settings.classes.description],[reason]));
return;
}
if(!on){
cell.append(button(text('turnOn'),definition.onValue,text('turnOnLabel',definition.label)));
}else if(state.outdated||state.missingPaths?.length){
cell.append(' ',button(text('redirectFix'),definition.onValue,text('redirectFixLabel',definition.label)));
}
}
#renderRateLimitForm(cell,definition,state,value,button,zone)
{
const options=definition.rateLimit;
const allSeconds=(pairs)=>pairs.map(([seconds])=>Number(seconds));
const limits=state.limits??{plan:null,rules:null,periods:allSeconds(options.periods),timeouts:allSeconds(options.timeouts)};
const fromRule=state.config?.paths?.length?rateLimitConfig(options,[state.config.paths.join(','),state.config.requests,state.config.period,state.config.timeout].join(';')):null;
const initial=rateLimitConfig(options,value)??fromRule??rateLimitConfig(options,options.default);
const idPrefix=ROOT_ID+'-rate-limit-';
const form=element('div');
form.setAttribute(RATE_LIMIT_FORM_ATTRIBUTE,'');
const paths=element('fieldset',[],[element('legend',[],[text('rateLimitPaths')])]);
for(const[path,label]of options.paths){
const input=element('input');
input.type='checkbox';
input.value=path;
input.checked=initial?.paths.includes(path)??false;
input.disabled=this.#busy;
paths.append(element('div',[],[element('label',[],[input,' ',label])]));
}
const requests=element('input',['small-text']);
requests.type='number';
requests.id=idPrefix+'requests';
requests.min='1';
requests.max=String(options.maxRequests);
requests.step='1';
requests.required=true;
requests.value=String(initial?.requests??'');
requests.disabled=this.#busy;
const label=(key,control)=>
{
const node=element('label',[],[text(key)]);
node.htmlFor=control.id;
return node;
};
const durations=(field,pairs,allowed,current)=>
{
const select=element('select');
select.id=idPrefix+field;
select.dataset.field=field;
select.disabled=this.#busy;
for(const[seconds,durationLabel]of pairs.filter(([seconds])=>allowed.includes(Number(seconds)))){
const option=element('option',[],[durationLabel]);
option.value=seconds;
option.selected=seconds===current;
select.append(option);
}
return select;
};
const period=durations('period',options.periods,limits.periods,initial?.period??null);
const timeout=durations('timeout',options.timeouts,limits.timeouts,initial?.timeout??null);
form.append(paths,element('p',[],[label('rateLimitRequests',requests),' ',requests,' ',label('rateLimitPeriod',period),' ',period]),element('p',[],[label('rateLimitTimeout',timeout),' ',timeout]));
if(!state.exists&&limits.rules!==null&&Number.isInteger(state.total)&&state.total>=limits.rules&&state.others?.length){
const replace=element('select');
replace.id=idPrefix+'replace';
replace.dataset.field='replace';
replace.disabled=this.#busy;
for(const other of state.others){
const option=element('option',[],[text('rateLimitOther',other.description||other.id,other.expression)]);
option.value=other.id;
option.dataset.name=other.description||other.id;
option.dataset.expression=other.expression;
replace.append(option);
}
form.append(element('p',[settings.classes.description],[text('rateLimitFull')]),element('p',[],[label('rateLimitReplace',replace),' ',replace]));
}
form.append(element('p',[settings.classes.description],[limits.plan?text('rateLimitPlan',zone?.plan??limits.plan,limits.rules??'—',state.total??0):text('rateLimitPlanUnknown')]));
const actions=element('p',[],[button(text('apply'),'',text('applyLabel',definition.label),true)]);
if(value!==definition.offValue){
actions.append(' ',button(text('turnOff'),definition.offValue,text('turnOffLabel',definition.label)));
}
form.append(actions);
cell.append(form);
this.#syncRateLimitPaths(form);
}
#syncRateLimitPaths(form)
{
const checkboxes=[...form.querySelectorAll('input[type="checkbox"]')];
const all=checkboxes.find((input)=>input.value===RATE_LIMIT_ALL_PATHS);
for(const input of checkboxes){
if(input!==all){
input.dataset.disabled=String(Boolean(all?.checked));
input.disabled=this.#busy||input.dataset.disabled==='true';
}
}
}
#applyRateLimitForm(row,id)
{
const options=settings.definitions[id].rateLimit;
const form=row.querySelector('['+RATE_LIMIT_FORM_ATTRIBUTE+']');
if(!form){
return;
}
const checked=[...form.querySelectorAll('input[type="checkbox"]:checked')].map((input)=>input.value);
const paths=checked.includes(RATE_LIMIT_ALL_PATHS)?[RATE_LIMIT_ALL_PATHS]:options.pathSets.find((set)=>set.length===checked.length&&set.every((path)=>checked.includes(path)));
const field=(name)=>form.querySelector('select[data-field="'+name+'"]');
const value=paths?[paths.join(','),form.querySelector('input[type="number"]')?.value.trim()??'',field('period')?.value??'',field('timeout')?.value??''].join(';'):'';
if(!rateLimitConfig(options,value)){
this.#setNotice('change',settings.classes.noticeError,parts('rateLimitInvalid',formatNumber(options.maxRequests)));
return;
}
const replace=field('replace')?.selectedOptions[0]??null;
this.change(id,value,replace?{id:replace.value,name:replace.dataset.name??replace.value,expression:replace.dataset.expression??''}:null);
}
async change(id,value,replace=null)
{
const definition=settings.definitions[id];
const zone=this.#zone();
if(!definition||!zone||this.#busy){
return;
}
let confirmText=replace?text('rateLimitReplaceConfirm',replace.name,replace.expression):definition.confirm?.[value];
if(!confirmText&&HEADER_CONTROLS.includes(definition.control)&&value!==definition.offValue){
confirmText=this.#headerConfirm(id,definition,value,zone);
}
if(confirmText){
let confirmed=false;
try{
const actionLabel=definition.control===CONTROLS.ACTION
?text('purge')
:(definition.offValue!==null&&value===definition.offValue
?text('turnOff')
:([CONTROLS.SELECT,CONTROLS.RATE_LIMIT,...HEADER_CONTROLS].includes(definition.control)?text('apply'):text('turnOn')));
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
const issued=await requestToken({zone:zone.id,zoneName:zone.name??'',setting:id,value,replace});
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
const done=definition.control===CONTROLS.ACTION
?parts('purged')
:parts('changed',definition.label,valueLabel(definition,String(result.after??value)));
if(result.replaced){
done.push(' ',text('rateLimitReplaced',result.replaced.description||result.replaced.id));
}
this.#setNotice('change',settings.classes.noticeSuccess,done);
if(result.expressionUpdated){
done.push(' ',text('redirectExpressionUpdated'));
}
if(result.pending){
this.#addNotice('change',settings.classes.noticeWarning,parts('redirectPending'));
}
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
const change=(entry.action
?entry.label
:(entry.before!==''?text('logChange',entry.label,entry.before,entry.value):text('logChangeTo',entry.label,entry.value)))
+(entry.replaced?' '+text('logReplaced',entry.replaced):'');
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
