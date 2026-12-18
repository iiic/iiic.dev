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
EMAIL_DESTINATIONS:'email-destinations',
EMAIL_RULES:'email-rules',
EMAIL_CATCH_ALL:'email-catch-all',
EMAIL_DNS:'email-dns',
EMAIL_ACTIVITY:'email-activity',
SECURITY_SCAN:'security-scan',
SECURITY_INSIGHTS:'security-insights',
});
const SECURITY_CONTROLS=Object.freeze([CONTROLS.SECURITY_SCAN,CONTROLS.SECURITY_INSIGHTS]);
const READ_TOKEN_REUSE=120000;
const SCAN_PENDING_GRACE=90000;
const EMAIL_LIST_CONTROLS=Object.freeze([CONTROLS.EMAIL_DESTINATIONS,CONTROLS.EMAIL_RULES,CONTROLS.EMAIL_CATCH_ALL,CONTROLS.EMAIL_DNS,CONTROLS.EMAIL_ACTIVITY]);
const EMAIL_VALUE_CONTROLS=Object.freeze([CONTROLS.EMAIL_DESTINATIONS,CONTROLS.EMAIL_RULES,CONTROLS.EMAIL_CATCH_ALL]);
const EMAIL_ROUTING_SETTING='email_routing';
const EMAIL_FORM_ATTRIBUTE='data-email-form';
const EMAIL_FORMS=Object.freeze({DESTINATION_ADD:'destination-add',RULE_ADD:'rule-add',RULE_ACTION:'rule-action',CATCH_ALL:'catch-all'});
const DNS_TYPES=Object.freeze({MX:15,TXT:16});
const SECURITY_LEVEL_SETTING='security_level';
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
if(EMAIL_VALUE_CONTROLS.includes(definition.control)){
return emailValueLabel(definition,value);
}
const label=definition.choices.find(([choice])=>choice===value)?.[1];
if(label===undefined&&definition.control===CONTROLS.RATE_LIMIT){
return rateLimitLabel(definition,value)??value;
}
return label??value;
};
const emailValueLabel=function(definition,value)
{
const words=String(value??'').split(' ');
const values=settings.email?.values??{};
if(value===''){
return'';
}
if(words.length===1){
return definition.choices.find(([choice])=>choice===value)?.[1]??value;
}
if(words[0]===values.forward&&words.length<=3){
return words.length===2?text('emailForwardTo',words[1]):text('emailRuleForward',words[1],words[2]);
}
if(words.length===2&&words[0]===values.drop){
return text('emailRuleDrop',words[1]);
}
return words.length===2&&words[0]===values.add?text('emailAdd',words[1]):value;
};
const isEmail=(address)=>address.length<=settings.email.maxLength&&new RegExp('^(?:'+settings.email.emailRegex+')$').test(address);
const isLocalPart=(local)=>new RegExp('^(?:'+settings.email.localRegex+')$').test(local);
const txtValue=function(data)
{
const pieces=[...String(data??'').matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((match)=>match[1].replace(/\\(.)/g,'$1'));
return pieces.length?pieces.join(''):String(data??'');
};
const dnsComparable=(value)=>String(value??'').trim().replace(SPACES,' ').replace(/\.$/,'').toLowerCase();
const dnsQuery=async function(name,type)
{
const url=new URL(settings.email.dohUrl);
url.searchParams.set('name',name);
url.searchParams.set('type',type);
let response;
try{
response=await fetch(url,{headers:{Accept:'application/dns-json'},credentials:'omit',referrerPolicy:'no-referrer',cache:'no-store',signal:AbortSignal.timeout(settings.timeout)});
}catch(error){
throw new ToolError(error?.name==='TimeoutError'?text('timeout',Math.round(settings.timeout/1000)):text('emailDnsNetwork',url.host));
}
const data=response.ok?await response.json().catch(()=>null):null;
if(!data||(data.Status!==0&&data.Status!==3)){
throw new ToolError(text('emailDnsFailed',name,response.ok?String(data?.Status??'?'):'HTTP '+response.status));
}
return(Array.isArray(data.Answer)?data.Answer:[]).filter((answer)=>answer?.type===DNS_TYPES[type]).map((answer)=>String(answer.data??''));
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
if(change.target){
fields[settings.fields.target]=change.target.id;
fields[settings.fields.targetName]=change.target.name;
}
}
const data=await ajax(fields,'tokenRequest');
if(typeof data?.token!=='string'){
throw new ToolError(text('tokenRequest',text('invalid')));
}
return data;
};
const callApi=async function(method,token,query='')
{
let response;
try{
response=await fetch(settings.endpoint+query,{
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
#emailActivity=new Map();
#dnsChecks=new Map();
#security=new Map();
#securityLoading=false;
#securityTimer=0;
#readTokenCache=null;
#pendingScan=null;
#pollSince=new Map();
#scanScope='';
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
const emailForm=button.closest('['+EMAIL_FORM_ATTRIBUTE+']');
if(emailForm&&button.dataset.value===''){
this.#applyEmailForm(emailForm,id);
return;
}
if(button.dataset.target){
this.change(id,button.dataset.value,null,{id:button.dataset.target,name:button.dataset.targetName??''});
return;
}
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
if(event.target instanceof HTMLSelectElement&&event.target.dataset.current!==undefined&&event.target.closest('['+ATTRIBUTES.ROW+'], ['+EMAIL_FORM_ATTRIBUTE+']')&&!event.target.closest('['+RATE_LIMIT_FORM_ATTRIBUTE+'], ['+FORM_ATTRIBUTE+']')){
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
const name=this.#zoneName(zone);
return name?template.replace(':zone',name):template;
}
#zoneName(zone)
{
const domain=zone?.values?.[EMAIL_ROUTING_SETTING]?.domain;
return zone?.name||(typeof domain==='string'?domain:'');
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
ajax({action:settings.stateAction,[settings.nonceName]:settings.stateNonce,[settings.fields.report]:JSON.stringify(this.#dashboardReport())},'loadFailed')
.catch((error)=>console.warn('Nastavení Cloudflare: stav pro nástěnku se neuložil –',error?.message??error));
this.#render();
this.#setStatus([text('loaded',formatTime(new Date(),{timeStyle:'short'}))]);
this.#loadSecurity();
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
#dashboardReport()
{
const cloudflare=this.#report?.cloudflare??{};
return{
version:this.#report?.version,
cloudflare:cloudflare.error?{error:cloudflare.error}:{
zones:{items:(cloudflare.zones?.items??[]).map((zone)=>({id:zone.id,name:zone.name,values:{[SECURITY_LEVEL_SETTING]:zone.values?.[SECURITY_LEVEL_SETTING]??null}}))},
},
};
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
this.#loadSecurity();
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
}else if(definition.group===settings.email?.group){
stateCell.append(element('p',[settings.classes.description],[text('emailPermission')]));
}
return;
}
if(EMAIL_LIST_CONTROLS.includes(definition.control)){
this.#renderEmailRow(id,definition,state,zone,stateCell,controlCell,wide);
return;
}
if(SECURITY_CONTROLS.includes(definition.control)){
this.#renderSecurityRow(definition,zone,stateCell,controlCell,wide);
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
if(definition.attention.includes(value)||(id===EMAIL_ROUTING_SETTING&&value===definition.onValue&&String(state.status??'').startsWith('misconfigured'))){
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
if(id===EMAIL_ROUTING_SETTING&&state.status){
details.push(text('emailStatus',settings.texts.emailStatuses?.[state.status]??state.status));
if(value!==definition.onValue){
notes.push(text('emailRoutingOff'));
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
#button(caption,value,accessibleLabel,primary=false,target=null)
{
const node=element('button',primary?[settings.classes.button,settings.classes.buttonPrimary]:[settings.classes.button],[caption]);
node.type='button';
node.dataset.value=value;
node.setAttribute('aria-label',accessibleLabel);
node.disabled=this.#busy;
if(target){
node.dataset.target=target.id;
node.dataset.targetName=target.name;
}
return node;
}
#verifiedDestinations(zone)
{
return(zone?.values?.[settings.email.settings.destinations]?.items??[]).filter((item)=>item.verified);
}
#unverified(zone,emails)
{
const destinations=zone?.values?.[settings.email.settings.destinations];
if(!Array.isArray(destinations?.items)){
return[];
}
const verified=this.#verifiedDestinations(zone).map((item)=>item.email);
return(emails??[]).filter((email)=>!verified.includes(email));
}
#usedBy(zone,email)
{
const values=settings.email.values;
const rules=zone?.values?.[settings.email.settings.rules]?.items??[];
const catchAll=zone?.values?.[settings.email.settings.catchAll];
return[
...rules.filter((rule)=>rule.action===values.forward&&rule.destinations.includes(email)).map((rule)=>rule.address??(rule.name||rule.id)),
...(catchAll?.action===values.forward&&catchAll.destinations?.includes(email)?[text('emailCatchAllName')+(catchAll.enabled?'':' ('+text('emailRuleDisabled')+')')]:[]),
];
}
#actionSelect(zone,current,first,label)
{
const values=settings.email.values;
const select=element('select');
select.dataset.field='action';
select.disabled=this.#busy;
select.setAttribute('aria-label',label);
const choices=[...first,...this.#verifiedDestinations(zone).map((item)=>[values.forward+' '+item.email,text('emailForwardTo',item.email)]),[values.drop,text('emailDropChoice')]];
if(current!==null&&current!==''&&!choices.some(([choice])=>choice===current)){
const words=current.split(' ');
const option=element('option',[],[words[0]===values.forward?text('emailForwardTo',words.slice(1).join(' '))+' – '+text('emailNotVerifiedShort'):text('emailCustomChoice')]);
option.value=current;
option.disabled=true;
option.selected=true;
select.append(option);
}
for(const[choice,choiceLabel]of choices){
const option=element('option',[],[choiceLabel]);
option.value=choice;
option.selected=choice===current;
select.append(option);
}
if(current!==null){
select.dataset.current=current;
}
return select;
}
#emailTable(headings,rows,emptyText)
{
const head=element('tr',[],headings.map((heading)=>
{
const cell=element('th',[],[heading]);
cell.scope='col';
return cell;
}));
const empty=element('td',[],[emptyText]);
empty.colSpan=headings.length;
const body=element('tbody',[],rows.length?rows.map((cells)=>element('tr',[],cells.map((cell)=>element('td',[],[cell])))):[element('tr',[],[empty])]);
return element('table',[settings.classes.widefat,settings.classes.emailList],[element('thead',[],[head]),body]);
}
#label(caption,control)
{
const node=element('label',[],[caption]);
node.htmlFor=control.id;
return node;
}
#submitOnEnter(input,button)
{
input.addEventListener('keydown',(event)=>
{
if(event.key==='Enter'&&!event.isComposing){
event.preventDefault();
button.click();
}
});
}
#renderEmailRow(id,definition,state,zone,stateCell,controlCell,wide)
{
const values=settings.email.values;
const routing=zone?.values?.[EMAIL_ROUTING_SETTING];
const notes=[];
if(routing&&!routing.error&&routing.value!==settings.definitions[EMAIL_ROUTING_SETTING]?.onValue&&[CONTROLS.EMAIL_RULES,CONTROLS.EMAIL_CATCH_ALL].includes(definition.control)){
notes.push(text('emailRoutingOffNote'));
}
const show=(label,valueState,details=[])=>
{
if(valueState){
stateCell.classList.add(settings.classes.statePrefix+valueState);
}
stateCell.replaceChildren(element('strong',[],[label]),...(details.length?[element('p',[settings.classes.description],[details.join(' · ')])]:[]),...notes.map((note)=>element('p',[settings.classes.description],[note])));
};
const below=()=>controlCell.append(element('p',[settings.classes.description],[text('emailBelow')]));
const plain=(key)=>
{
const node=element('button',[settings.classes.button],[text(key)]);
node.type='button';
node.disabled=this.#busy;
return node;
};
switch(definition.control){
case CONTROLS.EMAIL_CATCH_ALL:{
const value=String(state.value??'');
if(state.enabled&&state.action===values.forward&&this.#unverified(zone,state.destinations).length){
notes.push(text('emailCatchAllUnverified'));
}
show(emailValueLabel(definition,value),value===definition.choices[0]?.[0]?VALUE_STATES.OFF:VALUE_STATES.ON);
const form=element('div');
form.setAttribute(EMAIL_FORM_ATTRIBUTE,EMAIL_FORMS.CATCH_ALL);
const apply=this.#button(text('apply'),'',text('applyLabel',definition.label));
apply.dataset.disabled='true';
apply.disabled=true;
form.append(this.#actionSelect(zone,value,[definition.choices[0]],definition.label),' ',apply);
if(!this.#verifiedDestinations(zone).length){
form.append(element('p',[settings.classes.description],[text('emailNoVerified')]));
}
controlCell.append(form);
break;
}
case CONTROLS.EMAIL_DESTINATIONS:{
const items=state.items??[];
const pending=items.filter((item)=>!item.verified).length;
show(text('emailDestinationsCount',items.length),items.length?VALUE_STATES.ON:VALUE_STATES.OFF,pending?[text('emailPendingCount',pending)]:[]);
below();
this.#renderDestinations(wide,state,zone);
break;
}
case CONTROLS.EMAIL_RULES:{
const items=state.items??[];
const disabled=items.filter((item)=>!item.enabled).length;
show(text('emailRulesCount',items.length),items.length?VALUE_STATES.ON:VALUE_STATES.OFF,disabled?[text('emailDisabledCount',disabled)]:[]);
below();
this.#renderRules(wide,state,zone);
break;
}
case CONTROLS.EMAIL_DNS:{
const records=state.records??[];
show(records.length?text('emailDnsCount',records.length):text('emailDnsNone'),null);
const check=plain('emailDnsCheck');
check.addEventListener('click',()=>this.#checkDns(zone,state,check));
controlCell.append(check);
this.#renderDns(wide,zone,state);
break;
}
case CONTROLS.EMAIL_ACTIVITY:{
const loaded=this.#emailActivity.get(zone?.id??'');
show(Array.isArray(loaded?.activity?.items)?text('emailActivityCount',loaded.activity.items.length):'—',null);
const load=plain(loaded?'emailActivityReload':'emailActivityLoad');
load.addEventListener('click',()=>this.#loadActivity(zone,load));
controlCell.append(load);
this.#renderActivity(wide,zone);
break;
}
}
}
#renderDestinations(wide,state,zone)
{
if(!wide){
return;
}
const values=settings.email.values;
const rows=(state.items??[]).map((item)=>
{
const verified=item.verified?new Date(item.verified):null;
const used=this.#usedBy(zone,item.email);
return[
item.email,
verified&&!Number.isNaN(verified.getTime())?text('emailVerifiedOn',formatTime(verified,{dateStyle:'medium'})):element('strong',[],[text('emailPending')]),
used.length?used.join(', '):'—',
this.#button(text('emailDelete'),values.delete,text('emailDeleteLabel',item.email),false,{id:item.id,name:item.email}),
];
});
const input=element('input',[settings.classes.regularText]);
input.type='email';
input.id=ROOT_ID+'-email-destination';
input.dataset.field='email';
input.autocomplete='email';
input.spellcheck=false;
input.maxLength=settings.email.maxLength;
input.disabled=this.#busy;
const add=this.#button(text('emailAddButton'),'',text('emailDestinationAddLabel'),true);
this.#submitOnEnter(input,add);
const form=element('p',[],[this.#label(text('emailDestinationNew'),input),' ',input,' ',add]);
form.setAttribute(EMAIL_FORM_ATTRIBUTE,EMAIL_FORMS.DESTINATION_ADD);
wide.cells[0].replaceChildren(
this.#emailTable([text('emailColDestination'),text('emailColVerified'),text('emailColUsedBy'),text('emailColActions')],rows,text('emailNoDestinations')),
...(state.truncated?[element('p',[settings.classes.description],[text('emailTruncated')])]:[]),
form,
element('p',[settings.classes.description],[text('emailDestinationHint')]),
);
wide.hidden=false;
}
#renderRules(wide,state,zone)
{
if(!wide){
return;
}
const values=settings.email.values;
const toggle=settings.definitions[EMAIL_ROUTING_SETTING]??{onValue:'on',offValue:'off'};
const domain=state.domain??zone?.name??'';
const items=[...(state.items??[])].sort((first,second)=>String(first.address??'￿').localeCompare(String(second.address??'￿')));
const rows=items.map((rule)=>
{
const name=rule.address??(rule.name||rule.id);
const target={id:rule.id,name};
const unverified=rule.action===values.forward?this.#unverified(zone,rule.destinations):[];
const action={
[values.forward]:()=>text('emailForwardTo',rule.destinations.join(', '))+(unverified.length?' – '+text('emailNotVerifiedShort'):''),
[values.drop]:()=>text('emailDropChoice'),
[values.worker]:()=>text('emailWorker',rule.destinations.join(', ')),
}[rule.action]?.()??text('emailCustomChoice');
const controls=[rule.enabled
?this.#button(text('turnOff'),toggle.offValue,text('turnOffLabel',name),false,target)
:this.#button(text('turnOn'),toggle.onValue,text('turnOnLabel',name),false,target)];
if(rule.address){
const current=rule.action===values.forward&&rule.destinations.length===1?values.forward+' '+rule.destinations[0]:(rule.action===values.drop?values.drop:values.custom);
const form=element('span');
form.setAttribute(EMAIL_FORM_ATTRIBUTE,EMAIL_FORMS.RULE_ACTION);
form.dataset.target=rule.id;
form.dataset.targetName=name;
const apply=this.#button(text('apply'),'',text('applyLabel',name));
apply.dataset.disabled='true';
apply.disabled=true;
form.append(this.#actionSelect(zone,current,[],text('emailActionLabel',name)),' ',apply);
controls.push(' ',form);
}
controls.push(' ',this.#button(text('emailDelete'),values.delete,text('emailDeleteLabel',name),false,target));
return[
rule.address?element('code',[],[rule.address]):text('emailOtherMatcher',name),
action,
rule.enabled?text('emailRuleActive'):element('strong',[],[text('emailRuleDisabled')]),
controls,
];
});
const content=[
this.#emailTable([text('emailColAddress'),text('emailColAction'),text('emailColState'),text('emailColActions')],rows,text('emailNoRules')),
...(state.truncated?[element('p',[settings.classes.description],[text('emailTruncated')])]:[]),
];
if(domain){
const local=element('input');
local.type='text';
local.id=ROOT_ID+'-email-local';
local.dataset.field='local';
local.autocomplete='off';
local.spellcheck=false;
local.maxLength=64;
local.inputMode='email';
local.disabled=this.#busy;
const add=this.#button(text('emailAddButton'),'',text('emailRuleAddLabel'),true);
this.#submitOnEnter(local,add);
const form=element('p',[],[this.#label(text('emailRuleNew'),local),' ',local,element('span',[],['@'+domain]),' ',this.#actionSelect(zone,null,[],text('emailRuleNewAction')),' ',add]);
form.setAttribute(EMAIL_FORM_ATTRIBUTE,EMAIL_FORMS.RULE_ADD);
form.dataset.domain=domain;
content.push(form);
if(!this.#verifiedDestinations(zone).length){
content.push(element('p',[settings.classes.description],[text('emailNoVerified')]));
}
}else{
content.push(element('p',[settings.classes.description],[text('emailNoDomain')]));
}
wide.cells[0].replaceChildren(...content);
wide.hidden=false;
}
#expectedRecords(domain,records)
{
const fqdn=(name)=>
{
const value=dnsComparable(name);
return value===''||value==='@'?domain:(value===domain||value.endsWith('.'+domain)?value:value+'.'+domain);
};
const list=records.some((record)=>['MX','TXT'].includes(record.type))
?records.filter((record)=>['MX','TXT'].includes(record.type)).map((record)=>({type:record.type,name:fqdn(record.name),content:record.content,priority:record.priority}))
:[...settings.email.mxHosts.map((host)=>({type:'MX',name:domain,content:host,priority:null})),{type:'TXT',name:domain,content:'v=spf1 '+settings.email.spfInclude+' ~all',priority:null}];
list.push({type:'TXT',name:'_dmarc.'+domain,content:settings.email.dmarcDefault,priority:null,dmarc:true});
return list.map((record)=>({...record,spf:record.type==='TXT'&&/^v=spf1\b/i.test(record.content),key:[record.type,record.name,record.content].join('|')}));
}
#renderDns(wide,zone,state)
{
if(!wide){
return;
}
const domain=state.domain??zone?.name??'';
if(!domain){
wide.hidden=true;
return;
}
const check=this.#dnsChecks.get(zone?.id??'');
const rows=this.#expectedRecords(domain,state.records??[]).map((record)=>[
record.type,
element('code',[],[record.name]),
[element('code',[],[(record.priority!==null?record.priority+' ':'')+record.content]),...(record.dmarc?[' ',text('emailDnsDmarcSuggested')]:[])],
check?.results?.get(record.key)??text(check?.results?'emailDnsNotChecked':'emailDnsUnchecked'),
]);
const content=[this.#emailTable([text('emailDnsColType'),text('emailDnsColName'),text('emailDnsColContent'),text('emailDnsColPublic')],rows,'—')];
if(check?.error){
content.push(element('p',[],[element('strong',[],[text('emailDnsCheckFailed',check.error)])]));
}else if(check?.checkedAt){
content.push(...check.notes.map((note)=>element('p',[],[element('strong',[],[note])])),element('p',[settings.classes.description],[text('emailDnsChecked',formatTime(check.checkedAt,{timeStyle:'short'}))]));
}
content.push(element('p',[settings.classes.description],[...parts('emailDmarcHint',element('code',[],['_dmarc']),element('code',[],[settings.email.dmarcDefault])),' ',this.#externalLink(this.#dashboardUrl(settings.email.dmarcLink,zone),text('emailDmarcLink'))]));
wide.cells[0].replaceChildren(...content);
wide.hidden=false;
}
async #checkDns(zone,state,button)
{
const domain=state.domain??zone?.name??'';
if(!zone||!domain||this.#busy){
return;
}
button.disabled=true;
this.#setStatus([text('emailDnsChecking')],true);
const mark=(symbol)=>
{
const node=element('span',[],[symbol+' ']);
node.setAttribute('aria-hidden','true');
return node;
};
const ok=(found='')=>[mark('✓'),text('emailDnsOk'),...(found?[': ',element('code',[],[found])]:[])];
const bad=(reason)=>element('strong',[],[mark('✗'),reason]);
const mxOf=(data)=>
{
const[priority,host]=data.trim().split(/\s+/);
return{priority:Number(priority),host:dnsComparable(host)};
};
try{
const queries=new Map();
const lookup=(type,name)=>
{
const key=type+' '+name;
if(!queries.has(key)){
queries.set(key,dnsQuery(name,type));
}
return queries.get(key);
};
const expected=this.#expectedRecords(domain,state.records??[]);
const results=new Map();
const notes=[];
for(const record of expected){
const answers=await lookup(record.type,record.name);
if(record.type==='MX'){
const match=answers.map(mxOf).find((item)=>item.host===dnsComparable(record.content));
results.set(record.key,!match?bad(text('emailDnsMissing')):(record.priority===null||match.priority===record.priority?ok():['! ',text('emailDnsPriority',match.priority)]));
continue;
}
const found=answers.map(txtValue);
if(record.dmarc){
const dmarc=found.filter((value)=>/^v=DMARC1\b/i.test(value.trim()));
results.set(record.key,dmarc.length===1?ok(dmarc[0]):bad(text(dmarc.length?'emailDnsDmarcMany':'emailDnsDmarcMissing')));
}else if(record.spf){
const spf=found.filter((value)=>/^v=spf1\b/i.test(value.trim()));
const valid=spf.length===1&&dnsComparable(spf[0]).split(' ').includes(settings.email.spfInclude);
results.set(record.key,valid?ok(dnsComparable(spf[0])===dnsComparable(record.content)?'':spf[0]):bad(spf.length>1?text('emailDnsSpfMany'):(spf.length?text('emailDnsSpfOther',spf[0]):text('emailDnsMissing'))));
}else{
results.set(record.key,found.some((value)=>dnsComparable(value)===dnsComparable(record.content))?ok():bad(text('emailDnsMissing')));
}
}
for(const name of new Set(expected.filter((record)=>record.type==='MX').map((record)=>record.name))){
const known=expected.filter((record)=>record.type==='MX'&&record.name===name).map((record)=>dnsComparable(record.content));
const others=(await lookup('MX',name)).map((data)=>mxOf(data).host).filter((host)=>host&&!known.includes(host));
if(others.length){
notes.push(text('emailDnsOtherMx',name,others.join(', ')));
}
}
this.#dnsChecks.set(zone.id,{results,notes,checkedAt:new Date()});
}catch(error){
if(!(error instanceof ToolError)){
console.error(error);
}
this.#dnsChecks.set(zone.id,{error:error instanceof ToolError?error.message:text('unexpectedError')});
}finally{
this.#setStatus([]);
}
this.#render();
}
#renderActivity(wide,zone)
{
if(!wide){
return;
}
const loaded=this.#emailActivity.get(zone?.id??'');
if(!loaded){
wide.hidden=true;
return;
}
const error=loaded.error??(loaded.activity?.error?codeText(loaded.activity.error.code,loaded.activity.error.message):null);
if(error!==null){
wide.cells[0].replaceChildren(element('p',[],[element('strong',[],[text('emailActivityFailed',error)])]),element('p',[settings.classes.description],[text('emailActivityPermission')]));
wide.hidden=false;
return;
}
const activity=loaded.activity;
const time=(value)=>
{
const date=new Date(value);
return Number.isNaN(date.getTime())?value:formatTime(date);
};
const rows=(activity.items??[]).map((item)=>[
time(item.datetime),
item.from,
item.to,
item.subject||'—',
[
settings.texts.emailActivityStatuses?.[item.status]??item.status,
...(item.action?[' ('+(settings.texts.emailActivityActions?.[item.action]??item.action)+')']:[]),
...(item.isSpam?[' – ',element('strong',[],[text('emailActivitySpam')])]:[]),
...(item.errorDetail?[element('br'),item.errorDetail]:[]),
],
['SPF ',item.spf||'—',', DKIM ',item.dkim||'—',', DMARC ',item.dmarc||'—'],
]);
wide.cells[0].replaceChildren(
element('p',[settings.classes.description],[text('emailActivityRange',time(activity.from),time(activity.to),formatTime(loaded.loadedAt,{timeStyle:'short'}))]),
this.#emailTable([text('emailActivityColTime'),text('emailActivityColFrom'),text('emailActivityColTo'),text('emailActivityColSubject'),text('emailActivityColResult'),text('emailActivityColChecks')],rows,text('emailActivityEmpty')),
element('p',[settings.classes.description],[text('emailActivityPrivacy')]),
);
wide.hidden=false;
}
async #loadActivity(zone,button)
{
if(!zone||this.#busy){
return;
}
button.disabled=true;
this.#setStatus([text('emailActivityLoading')],true);
try{
const{token}=await requestToken();
const data=await callApi('GET',token,'?'+settings.email.activityParameter+'='+encodeURIComponent(zone.id));
this.#emailActivity.set(zone.id,{activity:data.activity&&typeof data.activity==='object'?data.activity:{error:{code:'',message:text('invalid')}},loadedAt:new Date()});
}catch(error){
if(!(error instanceof ToolError)){
console.error(error);
}
this.#emailActivity.set(zone.id,{error:error instanceof ToolError?error.message:text('unexpectedError'),loadedAt:new Date()});
}finally{
this.#setStatus([]);
}
this.#render();
}
async #readToken()
{
if(this.#readTokenCache&&this.#readTokenCache.until>Date.now()){
return this.#readTokenCache.token;
}
const{token}=await requestToken();
this.#readTokenCache={token,until:Date.now()+READ_TOKEN_REUSE};
return token;
}
#scanRunning(zoneId)
{
const items=this.#security.get(zoneId)?.data?.scans?.items??[];
if(items.some((scan)=>scan.status===settings.security.running)){
return true;
}
const pending=this.#pendingScan;
if(!pending||pending.zone!==zoneId){
return false;
}
if((pending.id&&items.some((scan)=>scan.id===pending.id))||Date.now()-pending.startedAt>SCAN_PENDING_GRACE){
this.#pendingScan=null;
return false;
}
return true;
}
#pollStopped(zoneId)
{
return Date.now()-(this.#pollSince.get(zoneId)??Date.now())>settings.security.pollLimit*1000;
}
async #loadSecurity()
{
clearTimeout(this.#securityTimer);
this.#securityTimer=0;
const zone=this.#zone();
const state=zone?.values?.[settings.security.scanSetting];
if(!zone||!state||state.error||this.#securityLoading){
return;
}
const zoneId=zone.id;
const previous=this.#security.get(zoneId);
this.#securityLoading=true;
this.#renderSecurityRows();
try{
const token=await this.#readToken();
const data=await callApi('GET',token,'?'+settings.security.parameter+'='+encodeURIComponent(zoneId));
if(!data.security||typeof data.security!=='object'){
throw new ToolError(text('securityOutdated'));
}
this.#security.set(zoneId,{data:data.security,loadedAt:new Date()});
}catch(error){
if(!(error instanceof ToolError)){
console.error(error);
}
this.#readTokenCache=null;
this.#security.set(zoneId,{data:previous?.data??null,loadedAt:previous?.loadedAt??new Date(),error:error instanceof ToolError?error.message:text('unexpectedError')});
}finally{
this.#securityLoading=false;
}
this.#afterSecurity(zoneId);
}
#afterSecurity(zoneId)
{
const loaded=this.#security.get(zoneId);
const running=this.#scanRunning(zoneId);
if(running&&!this.#pollSince.has(zoneId)){
this.#pollSince.set(zoneId,Date.now());
}else if(!running&&this.#pollSince.has(zoneId)&&!loaded?.error){
this.#pollSince.delete(zoneId);
if(loaded?.data?.scans?.items?.[0]?.status&&loaded.data.scans.items[0].status!==settings.security.running){
this.#addNotice('change',settings.classes.noticeSuccess,parts('securityScanFinished',loaded.data.insights?.active??'?'));
}
}
if(zoneId!==this.#zone()?.id){
return;
}
this.#renderSecurityRows();
if(running&&!this.#pollStopped(zoneId)){
this.#securityTimer=setTimeout(()=>
{
this.#securityTimer=0;
if(document.hidden){
document.addEventListener('visibilitychange',()=>this.#loadSecurity(),{once:true});
return;
}
this.#loadSecurity();
},settings.security.pollInterval*1000);
}
}
#renderSecurityRows()
{
const zone=this.#zone();
for(const row of this.#root.querySelectorAll('tr['+ATTRIBUTES.ROW+']')){
const id=row.getAttribute(ATTRIBUTES.ROW);
const definition=settings.definitions[id];
if(definition&&SECURITY_CONTROLS.includes(definition.control)){
this.#renderRow(row,id,definition,zone?.values?.[id]??null,zone);
}
}
}
#scanConfirm(definition,value,zone)
{
const available=this.#security.get(zone?.id??'')?.data?.scans?.quota?.available;
return[text('securityScanConfirm',valueLabel(definition,value)),...(Number.isInteger(available)?[text('securityScanConfirmQuota',settings.security.quota,available)]:[])];
}
#renderSecurityRow(definition,zone,stateCell,controlCell,wide)
{
const options=settings.security;
const loaded=this.#security.get(zone?.id??'')??null;
const scan=definition.control===CONTROLS.SECURITY_SCAN;
const part=scan?loaded?.data?.scans:loaded?.data?.insights;
const description=(content)=>element('p',[settings.classes.description],[content]);
const show=(label,valueState,details=[],notes=[])=>
{
if(valueState){
stateCell.classList.add(settings.classes.statePrefix+valueState);
}
stateCell.replaceChildren(element('strong',[],[label]),...(details.length?[description(details.join(' · '))]:[]),...notes.map(description));
};
const refresh=element('button',[settings.classes.button],[text('securityRefresh')]);
refresh.type='button';
refresh.disabled=this.#busy||this.#securityLoading;
refresh.addEventListener('click',()=>this.#loadSecurity());
if(!part){
if(loaded?.error){
show(scan?text('securityFailed',loaded.error):'—',scan?VALUE_STATES.UNKNOWN:null);
}else{
show(text('securityLoading'),null);
}
if(scan){
controlCell.append(refresh);
}
return;
}
if(part.error){
show(text('unavailable',codeText(part.error.code,part.error.message)),VALUE_STATES.UNKNOWN,[],[text('securityPermission')]);
if(scan){
controlCell.append(refresh);
}
return;
}
const failed=loaded.error?[text('securityFailed',loaded.error)]:[];
const time=(value)=>
{
const date=new Date(value??'');
return Number.isNaN(date.getTime())?(value||'—'):formatTime(date);
};
if(scan){
const running=this.#scanRunning(zone.id);
const quota=part.quota??{};
const last=part.items?.[0]??null;
const details=[];
const notes=[...failed];
let label=last?text('securityScanLast',time(last.startedAt)):text('securityScanNever');
if(running){
const current=part.items?.find((item)=>item.status===options.running);
label=text('securityScanRunning');
details.push(text('securityScanStarted',current?time(current.startedAt):formatTime(new Date(this.#pendingScan?.startedAt??Date.now()))));
notes.push(this.#pollStopped(zone.id)?text('securityPollStopped',Math.round(options.pollLimit/60)):text('securityPolling',options.pollInterval));
}
if(Number.isInteger(quota.available)){
details.push(text('securityQuota',quota.available,Number.isInteger(quota.used)?quota.used+quota.available:options.quota));
if(quota.available===0){
notes.push(text('securityQuotaEmpty'));
}
}
show(label,null,details,notes);
const select=element('select');
select.setAttribute('aria-label',text('securityScope'));
select.disabled=this.#busy;
for(const[choice,choiceLabel]of definition.choices){
const option=element('option',[],[choiceLabel]);
option.value=choice;
option.selected=choice===(this.#scanScope||options.full);
select.append(option);
}
select.addEventListener('change',()=>
{
this.#scanScope=select.value;
});
const start=this.#button(text('securityScanStart'),'',text('securityScanStartLabel'),true);
start.dataset.disabled=String(running||quota.available===0);
start.disabled=this.#busy||start.dataset.disabled==='true';
controlCell.append(select,' ',start,' ',refresh);
return;
}
const labels=options.labels;
const counts=options.severities.filter((severity)=>part.bySeverity?.[severity]).map((severity)=>text('securitySeverityCount',labels.severities[severity]??severity,part.bySeverity[severity]));
const resolved=(part.items??[]).filter((item)=>item.status===options.resolved).length;
show(
part.active?text('securityInsightsCount',part.active):text('securityInsightsNone'),
part.bySeverity?.[options.severities[0]]?VALUE_STATES.ATTENTION:(part.active?null:VALUE_STATES.ON),
[...counts,...(resolved?[text('securityResolvedCount',resolved)]:[])],
failed,
);
controlCell.append(description(text('securityBelow')),description(this.#externalLink(this.#dashboardUrl(options.dashboardUrl,zone),text('securityDashboardLink'))));
if(!wide){
return;
}
const humanize=(slug)=>
{
const words=String(slug??'').replace(/_/g,' ').trim();
return words?words[0].toUpperCase()+words.slice(1):'—';
};
const lines=(items)=>items.filter((item)=>item!==null&&item!=='').flatMap((item,index)=>index?[element('br'),item]:[item]);
const rows=(part.items??[]).map((item)=>[
lines([
element('strong',[],[labels.severities[item.severity]??(item.severity||'—')]),
item.status===options.resolved?labels.statuses[item.status]:null,
item.userClassification?labels.classifications[item.userClassification]??item.userClassification:null,
]),
lines([humanize(item.issueClass),item.issueClass?element('code',[],[item.issueClass]):null,item.issueType?labels.types[item.issueType]??item.issueType:null]),
item.subject||'—',
time(item.since??item.timestamp),
lines([
item.resolveText||null,
item.resolveLink?this.#externalLink(this.#dashboardUrl(item.resolveLink,zone),text('securityResolveLink')):null,
item.extendedContext?text('securityExtended'):null,
item.detectionMethod?text('securityDetection',item.detectionMethod):null,
]),
]);
wide.cells[0].replaceChildren(
...failed.map((note)=>element('p',[],[element('strong',[],[note])])),
description(text('securityLoaded',formatTime(loaded.loadedAt,{timeStyle:'short'}))),
this.#emailTable([text('securityColSeverity'),text('securityColInsight'),text('securityColSubject'),text('securityColSince'),text('securityColResolve')],rows,text('securityEmpty')),
...(part.truncated?[description(text('securityTruncated',part.total,part.items.length))]:[]),
description(text('securityPrivacy')),
);
wide.hidden=false;
}
#applyEmailForm(form,id)
{
const values=settings.email.values;
const field=(name)=>form.querySelector('[data-field="'+name+'"]');
const target=form.dataset.target?{id:form.dataset.target,name:form.dataset.targetName??''}:null;
let value='';
switch(form.getAttribute(EMAIL_FORM_ATTRIBUTE)){
case EMAIL_FORMS.DESTINATION_ADD:{
const email=String(field('email')?.value??'').trim().toLowerCase();
if(!isEmail(email)){
this.#setNotice('change',settings.classes.noticeError,parts('emailInvalid',email));
return;
}
value=values.add+' '+email;
break;
}
case EMAIL_FORMS.RULE_ADD:{
const local=String(field('local')?.value??'').trim().toLowerCase();
const address=local+'@'+(form.dataset.domain??'');
const action=String(field('action')?.value??'');
if(!isLocalPart(local)||!isEmail(address)){
this.#setNotice('change',settings.classes.noticeError,parts('emailLocalInvalid',local));
return;
}
value=action===values.drop?values.drop+' '+address:values.forward+' '+address+' '+action.split(' ')[1];
break;
}
default:
value=String(field('action')?.value??'');
}
this.change(id,value,null,target);
}
#emailConfirm(definition,value,target,zone)
{
if(value!==settings.email.values.delete||!target){
return null;
}
if(definition.control===CONTROLS.EMAIL_RULES){
return[text('emailRuleDeleteConfirm',target.name)];
}
const used=this.#usedBy(zone,target.name);
return[text('emailDestinationDeleteConfirm',target.name),...(used.length?[text('emailDestinationUsed',used.join(', '))]:[])];
}
async change(id,value,replace=null,target=null)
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
if(!confirmText&&EMAIL_VALUE_CONTROLS.includes(definition.control)){
confirmText=this.#emailConfirm(definition,value,target,zone);
}
if(!confirmText&&definition.control===CONTROLS.SECURITY_SCAN){
confirmText=this.#scanConfirm(definition,value,zone);
}
if(confirmText){
let confirmed=false;
try{
const actionLabel=definition.control===CONTROLS.ACTION
?text('purge')
:definition.control===CONTROLS.SECURITY_SCAN?text('securityScanStart'):value===settings.email?.values.delete?text('emailDelete'):(definition.offValue!==null&&value===definition.offValue
?text('turnOff')
:([CONTROLS.SELECT,CONTROLS.RATE_LIMIT,...HEADER_CONTROLS].includes(definition.control)?text('apply'):text('turnOn')));
confirmed=await confirmDialog(text('confirmTitle',target?.name?text('emailItemLabel',definition.label,target.name):definition.label),confirmText,actionLabel);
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
const issued=await requestToken({zone:zone.id,zoneName:this.#zoneName(zone),setting:id,value,replace,target});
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
if(definition.control===CONTROLS.SECURITY_SCAN){
this.#pendingScan={zone:zone.id,id:String(result.scanId??''),startedAt:Date.now()};
this.#pollSince.set(zone.id,Date.now());
}
const done=definition.control===CONTROLS.ACTION
?parts('purged')
:definition.control===CONTROLS.SECURITY_SCAN?parts('securityScanStartedNotice',valueLabel(definition,value)):parts('changed',target?.name?text('emailItemLabel',definition.label,target.name):definition.label,valueLabel(definition,String(result.after??value)));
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
if(definition.control===CONTROLS.EMAIL_DESTINATIONS&&result.created){
this.#addNotice('change',settings.classes.noticeWarning,parts('emailDestinationAdded',value.split(' ')[1]??''));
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
