const SETTINGS_ELEMENT_ID='ddt-well-known-settings';
const DIALOGIC_MODULES=['./dialogic/0.2.1/modules/string/hashCode.mjs','./dialogic/0.2.1/dialogic.mjs'];
const LOADED_ATTRIBUTE='data-module-loaded';
const FAILED_ATTRIBUTE='data-module-failed';
const CONFIRM_VALUE='yes';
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
const normalizeFolder=function(folder)
{
const directory=String(settings.directory).toLowerCase();
let result=folder.trim().replaceAll('\\','/').replace(/^\/+|\/+$/g,'');
if(result.toLowerCase()===directory){
return'';
}
if(result.toLowerCase().startsWith(directory+'/')){
result=result.slice(directory.length+1).replace(/^\/+|\/+$/g,'');
}
return result;
};
const joinPath=(folder,name)=>folder===''?name:folder+'/'+name;
const kindOf=function(path)
{
const kinds=settings.kinds;
const lowercase=path.toLowerCase();
const name=lowercase.slice(lowercase.lastIndexOf('/')+1);
const extension=name.includes('.')?name.slice(name.lastIndexOf('.')+1):'';
if(kinds.jsonExtensions.includes(extension)||kinds.jsonPaths.includes(lowercase)){
return kinds.json;
}
if(kinds.xmlExtensions.includes(extension)||kinds.xmlPaths.includes(lowercase)){
return kinds.xml;
}
return kinds.text;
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
class WellKnownForm{
#form;
#folder;
#name;
#content;
#preview;
#lintNotice;
#nameList;
#nameOptions=[];
#nameFolder=null;
#editor=null;
#kind='';
#lintErrors=[];
#initial='';
#submitting=false;
#helpRow;
#helpCase;
#helpBlocks=new Map();
#helpKey=null;
constructor(form)
{
this.#form=form;
this.#folder=document.getElementById(settings.ids.folder);
this.#name=document.getElementById(settings.ids.name);
this.#content=document.getElementById(settings.ids.content);
this.#preview=document.getElementById(settings.ids.preview);
this.#lintNotice=document.getElementById(settings.ids.lintNotice);
this.#nameList=document.getElementById(settings.ids.nameList);
this.#helpRow=document.getElementById(settings.ids.helpRow);
this.#helpCase=document.getElementById(settings.ids.helpCase);
}
start()
{
if(!(this.#folder instanceof HTMLInputElement)||!(this.#name instanceof HTMLInputElement)||!(this.#content instanceof HTMLTextAreaElement)){
return;
}
this.#setupEditor();
this.#initial=this.#snapshot();
this.#updatePreview();
if(this.#nameList instanceof HTMLDataListElement){
this.#nameOptions=[...this.#nameList.options];
this.#filterNames();
this.#folder.addEventListener('input',()=>this.#filterNames());
}
this.#setupHelp();
this.#content.addEventListener('input',()=>this.#updateInsertButtons());
for(const input of[this.#folder,this.#name]){
input.addEventListener('input',()=>
{
this.#updatePreview();
this.#updateHelp();
});
input.addEventListener('change',()=>setTimeout(()=>this.#setupEditor()));
}
this.#form.addEventListener('submit',()=>
{
this.#submitting=true;
});
window.addEventListener('beforeunload',(event)=>
{
if(!this.#submitting&&this.#snapshot()!==this.#initial){
event.preventDefault();
}
});
}
#path()
{
return joinPath(normalizeFolder(this.#folder.value),this.#name.value.trim());
}
#snapshot()
{
return JSON.stringify([this.#folder.value,this.#name.value,this.#editor?this.#editor.codemirror.getValue():this.#content.value]);
}
#updatePreview()
{
if(this.#preview){
this.#preview.value='/'+settings.directory+'/'+joinPath(normalizeFolder(this.#folder.value),this.#name.value.trim()||'…');
}
}
#filterNames()
{
const folder=normalizeFolder(this.#folder.value);
if(folder===this.#nameFolder){
return;
}
this.#nameFolder=folder;
this.#nameList.replaceChildren(...this.#nameOptions.filter((option)=>(option.getAttribute(settings.attributes.folder)??'')===folder));
}
#setupEditor()
{
const codeEditor=window.wp?.codeEditor;
if(!settings.codeEditor||typeof codeEditor?.initialize!=='function'){
return;
}
const kind=kindOf(this.#path());
if(kind===this.#kind){
return;
}
let cursor=null;
if(this.#editor){
if(this.#editor.codemirror.hasFocus()){
cursor=this.#editor.codemirror.getCursor();
}
this.#editor.codemirror.toTextArea();
}
this.#kind=kind;
this.#lintErrors=[];
this.#showLintErrors();
const codemirror={...settings.codeEditor[kind]};
if(codemirror.lint){
codemirror.lint={
onUpdateLinting:(annotations,sorted,cm)=>
{
this.#lintErrors=annotations.filter((annotation)=>(annotation.severity??'error')==='error');
if(!cm.hasFocus()||!this.#lintErrors.length){
this.#showLintErrors();
}
},
};
}
this.#editor=codeEditor.initialize(this.#content,{codemirror});
this.#editor.codemirror.on('blur',()=>this.#showLintErrors());
this.#editor.codemirror.on('change',()=>this.#updateInsertButtons());
if(cursor){
this.#editor.codemirror.focus();
this.#editor.codemirror.setCursor(cursor);
}
}
#setupHelp()
{
if(!this.#helpRow){
return;
}
for(const block of this.#helpRow.querySelectorAll('['+settings.attributes.help+']')){
const key=block.getAttribute(settings.attributes.help)??'';
this.#helpBlocks.set(key,block);
if(!block.hidden){
this.#helpKey=key;
}
}
for(const button of this.#helpRow.querySelectorAll('['+settings.attributes.insert+']')){
button.parentElement.hidden=false;
}
this.#helpRow.addEventListener('click',(event)=>
{
const button=event.target instanceof Element?event.target.closest('button'):null;
const block=button?.closest('['+settings.attributes.help+']');
const sample=block?.querySelector('.'+settings.classes.helpSample);
const status=block?.querySelector('.'+settings.classes.helpStatus)??null;
if(!sample){
return;
}
if(button.hasAttribute(settings.attributes.insert)){
this.#insertSample(sample.textContent??'',status);
}else if(button.hasAttribute(settings.attributes.copy)){
this.#copySample(sample,status);
}
});
this.#updateHelp();
this.#updateInsertButtons();
}
#findHelp(folder,name)
{
const candidates=name!==''?[joinPath(folder,name)]:[];
if(folder!==''){
const first=folder.split('/')[0];
candidates.push(first+settings.helpFolderSuffix,first);
}
for(const candidate of candidates){
if(this.#helpBlocks.has(candidate)){
return[candidate,false];
}
const lowercase=candidate.toLowerCase();
for(const key of this.#helpBlocks.keys()){
if(key.toLowerCase()===lowercase){
return[key,true];
}
}
}
return null;
}
#updateHelp()
{
if(!this.#helpRow){
return;
}
const found=this.#findHelp(normalizeFolder(this.#folder.value),this.#name.value.trim());
const key=found?found[0]:null;
this.#helpRow.hidden=key===null;
if(this.#helpCase){
this.#helpCase.hidden=!found?.[1];
if(found?.[1]){
this.#helpCase.textContent=text('helpCase','/'+settings.directory+'/'+key);
}
}
if(key===this.#helpKey){
return;
}
this.#helpKey=key;
for(const[blockKey,block]of this.#helpBlocks){
block.hidden=blockKey!==key;
}
if(key!==null&&this.#contentValue().trim()===''){
this.#helpBlocks.get(key).open=true;
}
}
#contentValue()
{
return this.#editor?this.#editor.codemirror.getValue():this.#content.value;
}
#updateInsertButtons()
{
if(!this.#helpRow){
return;
}
const filled=this.#contentValue().trim()!=='';
for(const button of this.#helpRow.querySelectorAll('['+settings.attributes.insert+']')){
button.classList.toggle(settings.classes.disabled,filled);
button.setAttribute('aria-disabled',filled?'true':'false');
}
}
#insertSample(sample,status)
{
if(this.#contentValue().trim()!==''){
this.#announce(status,text('helpNotEmpty'));
return;
}
if(this.#editor){
this.#editor.codemirror.setValue(sample);
this.#editor.codemirror.focus();
}else{
this.#content.value=sample;
this.#content.focus();
}
this.#updateInsertButtons();
this.#announce(status,text('helpInserted'));
}
async #copySample(sample,status)
{
try{
await navigator.clipboard.writeText(sample.textContent??'');
this.#announce(status,text('helpCopied'));
}catch{
const range=document.createRange();
range.selectNodeContents(sample);
window.getSelection()?.removeAllRanges();
window.getSelection()?.addRange(range);
this.#announce(status,text('helpCopyFailed'));
}
}
#announce(status,message)
{
if(!status){
return;
}
status.textContent='';
requestAnimationFrame(()=>
{
status.textContent=message;
});
}
#showLintErrors()
{
if(!this.#lintNotice){
return;
}
this.#lintNotice.replaceChildren();
if(this.#lintErrors.length){
this.#lintNotice.append(element('div',[settings.classes.notice,settings.classes.noticeWarning,settings.classes.inline],[
element('p',[],[text('lintErrors',this.#lintErrors.length)]),
]));
}
}
}
const confirmed=new WeakSet();
document.addEventListener('submit',async(event)=>
{
const form=event.target;
const action=form instanceof HTMLFormElement?form.getAttribute(settings.attributes?.confirm??''):null;
if(!action||confirmed.has(form)){
return;
}
event.preventDefault();
const path=form.getAttribute(settings.attributes.path)??'';
const isDelete=action===settings.actions.delete;
let answer=false;
try{
answer=await confirmDialog(
text(isDelete?'deleteTitle':'overwriteTitle'),
text(isDelete?'delete':'overwrite',path),
text(isDelete?'deleteButton':'overwriteButton')
);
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
const form=document.getElementById(settings.ids.form)?.querySelector('form');
if(form instanceof HTMLFormElement){
new WellKnownForm(form).start();
}
}
