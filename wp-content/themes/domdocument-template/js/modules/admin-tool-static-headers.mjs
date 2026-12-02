const SETTINGS_ELEMENT_ID='ddt-static-headers-settings';
const DIALOGIC_MODULES=['./dialogic/0.2.0/modules/string/hashCode.mjs','./dialogic/0.2.0/dialogic.mjs'];
const LOADED_ATTRIBUTE='data-module-loaded';
const FAILED_ATTRIBUTE='data-module-failed';
const CONFIRM_VALUE='yes';
const PATTERN_PATTERN=/^\/[^\s#?%:*]*(?:\*[^\s#?%:*]*)?$/u;
let settings={};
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
const text=function(key,...values)
{
let index=0;
return String(settings.texts?.[key]??key).replace(/%(?:(\d+)\$)?s/g,(match,position)=>String(values[position?Number(position)-1:index++]??''));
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
const numberFormat=new Intl.NumberFormat(document.documentElement.lang||undefined);
const patternRegex=(pattern)=>new RegExp('^'+pattern.split('*').map((part)=>part.replace(/[.*+?^${}()|[\]\\\/-]/g,'\\$&')).join('.*')+'$','s');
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
class RuleForm{
#form;
#preview;
#matches;
#pattern;
#contentType;
#urls;
constructor(form,urls)
{
this.#form=form;
this.#preview=document.getElementById(settings.ids.preview);
this.#matches=document.getElementById(settings.ids.matches);
this.#pattern=document.getElementById(settings.ids.pattern);
const contentType=this.#field(settings.fields.contentType);
this.#contentType=contentType instanceof HTMLInputElement?contentType:null;
this.#urls=urls;
}
start()
{
this.#form.addEventListener('input',()=>this.#update());
this.#form.addEventListener('change',()=>this.#update());
this.#form.closest('#'+settings.ids.form)?.querySelectorAll('['+settings.attributes.preset+']').forEach((button)=>
{
button.addEventListener('click',()=>this.#applyPreset(JSON.parse(button.getAttribute(settings.attributes.preset)??'{}')));
});
this.#update();
}
#field(name)
{
const field=this.#form.elements.namedItem(name);
return field instanceof RadioNodeList?null:field;
}
#seconds(key)
{
const value=this.#field(settings.fieldPrefix+key)?.value.trim()??'';
const unit=this.#field(settings.fieldPrefix+key+settings.unitSuffix)?.value??'';
if(!/^\d{1,12}$/.test(value)||!(unit in settings.units)){
return null;
}
return Math.min(Number(value)*settings.units[unit],2147483647);
}
#flag(key)
{
return Boolean(this.#field(settings.fieldPrefix+key)?.checked);
}
#type()
{
return this.#form.elements.namedItem(settings.fields.type)?.value??settings.types.cache;
}
#contentTypeValue()
{
const value=(this.#contentType?.value??'').trim().replace(/[;\s]+$/,'');
return value.includes('"')?value:value.replace(/[ \t]*;[ \t]*/g,'; ');
}
#cacheControl()
{
const types=settings.types;
const type=this.#type();
const visibility=this.#field(settings.fields.visibility)?.value??'';
if(type===types.keep){
return null;
}
if(type===types.default){
return settings.cloudflareDefault;
}
if(type===types.noStore){
return types.noStore;
}
const parts=visibility!==''?[visibility]:[];
const duration=(key)=>
{
const seconds=this.#seconds(key);
if(seconds!==null){
parts.push(settings.durations[key]+'='+seconds);
}
};
if(type===types.noCache){
parts.push(types.noCache);
duration('staleIfError');
if(this.#flag('noTransform')){
parts.push(settings.flags.noTransform);
}
return parts.join(', ');
}
parts.push(settings.durations.maxAge+'='+(this.#seconds('maxAge')??0));
if(visibility!==settings.visibility.private){
duration('sMaxAge');
}
for(const[key,directive]of Object.entries(settings.flags)){
if(this.#flag(key)&&!(key==='proxyRevalidate'&&visibility===settings.visibility.private)){
parts.push(directive);
}
}
duration('staleWhileRevalidate');
duration('staleIfError');
return parts.join(', ');
}
#update()
{
const cacheControl=this.#cacheControl();
const contentType=this.#contentTypeValue();
if(this.#preview){
this.#preview.value=settings.headers.cacheControl+': '+(cacheControl??text('keepPreview'))+'\n'
+settings.headers.contentType+': '+(contentType!==''?contentType:text('contentTypeDefault'));
}
this.#contentType?.setCustomValidity(cacheControl===null&&contentType===''?text('nothingSet'):'');
this.#updateMatches();
}
#updateMatches()
{
if(!this.#matches||!this.#pattern||!this.#urls.length){
return;
}
const pattern=this.#pattern.value.trim().replaceAll('\\','/');
const normalized=pattern===''||pattern.startsWith('/')?pattern:'/'+pattern;
if(normalized===''){
this.#matches.value='';
return;
}
if(!PATTERN_PATTERN.test(normalized)){
this.#matches.value=text('patternInvalid');
return;
}
const regex=patternRegex(normalized);
const setsCache=this.#type()!==settings.types.keep;
const setsType=this.#contentTypeValue()!=='';
const later=settings.editedNumber>0?settings.rules.filter((rule)=>rule.number>settings.editedNumber).map((rule)=>({regex:patternRegex(rule.pattern),cacheControl:rule.cacheControl,contentType:rule.contentType})):[];
let matched=0;
let overridden=0;
for(const url of this.#urls){
if(regex.test(url)){
matched++;
const laterMatches=later.filter((rule)=>rule.regex.test(url));
if((setsCache||setsType)&&(!setsCache||laterMatches.some((rule)=>rule.cacheControl))&&(!setsType||laterMatches.some((rule)=>rule.contentType))){
overridden++;
}
}
}
this.#matches.value=matched===0
?text('matchesNone')
:overridden>0
?text('matchesOverridden',numberFormat.format(matched),numberFormat.format(overridden))
:text('matches',numberFormat.format(matched));
}
#applyPreset(preset)
{
const radios=this.#form.elements.namedItem(settings.fields.type);
if(radios instanceof RadioNodeList&&preset[settings.fields.type]){
radios.value=preset[settings.fields.type];
}
const visibility=this.#field(settings.fields.visibility);
if(visibility&&preset[settings.fields.visibility]!==undefined){
visibility.value=preset[settings.fields.visibility];
}
for(const key of Object.keys(settings.durations)){
const number=this.#field(settings.fieldPrefix+key);
const unit=this.#field(settings.fieldPrefix+key+settings.unitSuffix);
if(!number){
continue;
}
if(Array.isArray(preset[key])){
number.value=preset[key][0];
if(unit){
unit.value=preset[key][1];
}
}else if(key!=='maxAge'||preset[settings.fields.type]===settings.types.cache){
number.value='';
}
}
for(const key of Object.keys(settings.flags)){
const box=this.#field(settings.fieldPrefix+key);
if(box){
box.checked=preset[key]===true;
}
}
this.#update();
}
}
const startFileFilter=function(table,container)
{
const rows=[...table.tBodies[0]?.rows??[]];
if(!rows.length){
return;
}
const search=element('input');
search.type='search';
search.id=settings.ids.filter+'-hledat';
search.className='regular-text';
search.autocomplete='off';
search.spellcheck=false;
const searchLabel=element('label',[],[text('filterLabel')]);
searchLabel.htmlFor=search.id;
const kindSelect=element('select');
kindSelect.id=settings.ids.filter+'-druh';
kindSelect.append(new Option(text('kindAll'),''));
const kindsInTable=new Set(rows.map((row)=>row.getAttribute(settings.attributes.kind)));
for(const[kind,label]of Object.entries(settings.kinds)){
if(kindsInTable.has(kind)){
kindSelect.append(new Option(label,kind));
}
}
const kindLabel=element('label',[],[text('kindLabel')]);
kindLabel.htmlFor=kindSelect.id;
const ruleSelect=element('select');
ruleSelect.id=settings.ids.filter+'-pravidlo';
ruleSelect.append(new Option(text('ruleAll'),''),new Option(text('ruleNone'),'0'));
for(const rule of settings.rules){
ruleSelect.append(new Option(text('ruleNumber',rule.number,rule.pattern),String(rule.number)));
}
const ruleLabel=element('label',[],[text('ruleLabel')]);
ruleLabel.htmlFor=ruleSelect.id;
const summary=element('output');
summary.setAttribute('aria-live','polite');
summary.htmlFor.add(search.id,kindSelect.id,ruleSelect.id);
container.append(
element('span',[],[searchLabel,' ',search]),
element('span',[],[kindLabel,' ',kindSelect]),
element('span',[],[ruleLabel,' ',ruleSelect]),
summary
);
const filter=()=>
{
const query=search.value.trim().toLowerCase();
let shown=0;
for(const row of rows){
const visible=(query===''||(row.getAttribute(settings.attributes.url)??'').toLowerCase().includes(query))
&&(kindSelect.value===''||row.getAttribute(settings.attributes.kind)===kindSelect.value)
&&(ruleSelect.value===''||(row.getAttribute(settings.attributes.match)??'').split(' ').includes(ruleSelect.value));
row.hidden=!visible;
shown+=visible?1:0;
}
summary.value=text('shown',numberFormat.format(shown),numberFormat.format(rows.length));
};
let timer=0;
search.addEventListener('input',()=>
{
clearTimeout(timer);
timer=setTimeout(filter,150);
});
kindSelect.addEventListener('change',filter);
ruleSelect.addEventListener('change',filter);
filter();
};
const confirmed=new WeakSet();
document.addEventListener('submit',async(event)=>
{
const form=event.target;
const action=form instanceof HTMLFormElement?form.getAttribute(settings.attributes?.confirm??''):null;
if(!action||confirmed.has(form)){
return;
}
event.preventDefault();
let answer=false;
try{
answer=await confirmDialog(text('deleteTitle'),text('delete',form.getAttribute(settings.attributes.rule)??''),text('deleteButton'));
}catch(error){
console.error(error);
form.after(element('div',[settings.classes.notice,settings.classes.noticeError,settings.classes.inline],[element('p',[],[text('dialogsUnavailable')])]));
return;
}
if(answer){
confirmed.add(form);
form.requestSubmit();
}
});
const settingsElement=document.getElementById(SETTINGS_ELEMENT_ID);
if(settingsElement){
settings=JSON.parse(settingsElement.textContent??'{}');
const table=document.getElementById(settings.ids.files);
const urls=table instanceof HTMLTableElement?[...table.tBodies[0]?.rows??[]].map((row)=>row.getAttribute(settings.attributes.url)??''):[];
const form=document.getElementById(settings.ids.form)?.querySelector('form');
if(form instanceof HTMLFormElement){
new RuleForm(form,urls).start();
}
const filterContainer=document.getElementById(settings.ids.filter);
if(table instanceof HTMLTableElement&&filterContainer){
startFileFilter(table,filterContainer);
}
}
