const SETTINGS_ELEMENT_ID='ddt-automaticke-odkazy-nastaveni';
const DIALOGIC_MODULES=['./dialogic/0.2.1/modules/string/hashCode.mjs','./dialogic/0.2.1/dialogic.mjs'];
const LOADED_ATTRIBUTE='data-module-loaded';
const FAILED_ATTRIBUTE='data-module-failed';
const CONFIRM_VALUE='yes';
const MAX_POLL_FAILURES=20;
const WORD_CHARACTER=/[\p{L}\p{N}\p{M}_]/u;
const settings=(()=>
{
try{
const data=JSON.parse(document.getElementById(SETTINGS_ELEMENT_ID)?.textContent??'null');
return data?.context&&data?.texts&&data?.attributes?data:null;
}catch{
return null;
}
})();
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
const textCount=function(count)
{
const forms=settings.texts.textForms;
const form=count===1?forms[0]:(count>=2&&count<=4?forms[1]:forms[2]);
return form.replace('%s',count.toLocaleString(settings.locale));
};
const dateText=(milliseconds)=>new Intl.DateTimeFormat(settings.locale,{dateStyle:'medium',timeStyle:'short'}).format(new Date(milliseconds));
const element=function(tagName,classNames=[],content=[])
{
const node=document.createElement(tagName);
if(classNames.length){
node.className=classNames.join(' ');
}
node.append(...[content].flat(Infinity).filter((part)=>part!==null&&part!==undefined&&part!==''));
return node;
};
const resultBadge=function(result,place,count)
{
let label=settings.results[result]??result;
if(result===settings.resultKeys.notLinkable&&settings.places[place]){
label+=' – '+settings.places[place];
}
if(count>1){
label+=', '+count+'×';
}
return element('span',[settings.classes.result,settings.classes.resultPrefix+result],[label]);
};
const contextElement=function(context)
{
const[before='',match='',after='']=Array.isArray(context)?context.map(String):[];
return element('span',[settings.classes.context],[before,element('mark',[settings.classes.match],[match]),after]);
};
const parseElement=(html)=>new DOMParser().parseFromString(html,'text/html').body.firstElementChild;
const request=async function(action,params={},method='GET')
{
const body=new URLSearchParams({action,[settings.fields.nonce]:settings.nonce,...params});
const response=method==='GET'
?await fetch(settings.ajaxUrl+'?'+body.toString(),{credentials:'same-origin'})
:await fetch(settings.ajaxUrl,{method:'POST',body,credentials:'same-origin'});
let data=null;
try{
data=await response.json();
}catch{
data=null;
}
if(!data?.success){
throw new Error(data?.data?.message??text('requestFailed',response.status));
}
return data.data;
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
const cancelButton=element('button',[settings.classes.button],[text('dismiss')]);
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
class ScanPanel{
#root;
#termId;
#buttons;
#progress;
#status;
#findings;
#timer=0;
#failures=0;
#busy=false;
#findingsKey='';
#wasRunning=null;
constructor(root)
{
this.#root=root;
this.#termId=Number(root.getAttribute(settings.attributes.panel)||0);
this.#buttons=Object.fromEntries(Object.values(settings.buttons).map((action)=>[action,root.querySelector(`[${settings.attributes.action}="${action}"]`)]));
this.#progress=root.querySelector('.'+settings.classes.progress);
this.#status=root.querySelector('.'+settings.classes.status);
this.#findings=root.querySelector('div.'+settings.classes.findings);
root.addEventListener('click',(event)=>
{
const button=event.target instanceof Element?event.target.closest(`[${settings.attributes.action}]`):null;
if(button&&root.contains(button)){
event.preventDefault();
this.#onAction(button.getAttribute(settings.attributes.action));
}
});
this.#render(settings.status);
if(settings.status?.running){
this.#poll();
}
}
async #onAction(action)
{
if(this.#busy){
return;
}
const resume=action===settings.buttons.resume;
if(action===settings.buttons.start||resume){
if(settings.autoLinkTerms>0){
let confirmed=false;
try{
confirmed=await confirmDialog(text('confirmTitle'),text('confirmMessage',settings.autoLinkTerms),text('confirm'));
}catch(error){
this.#error(error.message);
return;
}
if(!confirmed){
return;
}
}
this.#send(settings.actions.start,{[settings.fields.term]:this.#termId||'',[settings.fields.resume]:resume?'1':''},text('starting'));
}else if(action===settings.buttons.cancel){
this.#send(settings.actions.cancel,{[settings.fields.term]:this.#termId||''},'');
}
}
async #send(action,params,message)
{
this.#busy=true;
this.#updateButtons({running:true});
if(message!==''&&this.#status){
this.#status.textContent=message;
}
try{
const status=await request(action,params,'POST');
this.#render(status);
if(status.running){
this.#poll();
}
}catch(error){
this.#error(error.message);
this.#updateButtons(settings.status);
}finally{
this.#busy=false;
}
}
#poll()
{
window.clearTimeout(this.#timer);
this.#timer=window.setTimeout(async()=>
{
try{
const status=await request(settings.actions.status,{[settings.fields.term]:this.#termId||''});
this.#failures=0;
this.#render(status);
if(status.running){
this.#poll();
}
}catch(error){
this.#failures++;
this.#error(error.message);
if(this.#failures<MAX_POLL_FAILURES){
this.#poll();
}
}
},settings.pollInterval);
}
#error(message)
{
if(this.#status){
this.#status.replaceChildren(element('span',[settings.classes.error],[message]));
}
}
#isMine(status)
{
const terms=Array.isArray(status?.terms)?status.terms:[];
return this.#termId===0?terms.length===0:terms.length===1&&terms[0]===this.#termId;
}
#updateButtons(status)
{
const running=Boolean(status?.running);
const blocked=Boolean(settings.problem)||(settings.context===settings.contexts.term&&!settings.savedTerm);
const{start,resume,cancel}=settings.buttons;
if(this.#buttons[start]){
this.#buttons[start].disabled=running||blocked||this.#busy;
}
if(this.#buttons[resume]){
this.#buttons[resume].hidden=!(status?.resumable&&this.#isMine(status));
this.#buttons[resume].disabled=running||blocked||this.#busy;
}
if(this.#buttons[cancel]){
this.#buttons[cancel].hidden=!running;
this.#buttons[cancel].disabled=this.#busy&&!running;
}
}
#render(status)
{
if(!status){
return;
}
settings.status=status;
this.#updateButtons(status);
const states=settings.states;
const total=Number(status.total)||0;
const done=Number(status.done)||0;
const showProgress=status.state!==states.idle&&status.state!==states.failed&&total>0;
if(this.#progress){
this.#progress.hidden=!showProgress;
const bar=this.#progress.querySelector('progress');
if(bar){
bar.max=Math.max(total,1);
bar.value=Math.min(done,total);
}
}
this.#status?.replaceChildren(...this.#statusLines(status));
this.#renderFindings(status);
if(this.#wasRunning&&!status.running&&typeof status.logHtml==='string'){
const log=document.querySelector(`[${settings.attributes.log}="${this.#termId}"]`);
const replacement=parseElement(status.logHtml);
if(log&&replacement){
log.replaceWith(replacement);
}
}
this.#wasRunning=Boolean(status.running);
}
#statusLines(status)
{
const states=settings.states;
const lines=[];
const add=(line,classNames=[])=>
{
if(line){
lines.push(element('span',classNames,[line]),element('br'));
}
};
const total=Number(status.total)||0;
const done=Number(status.done)||0;
if(settings.problem){
add(settings.problem,[settings.classes.error]);
}else if(settings.context===settings.contexts.term&&!settings.savedTerm){
add(text('saveFirst'));
}
if(status.state!==states.idle&&!this.#isMine(status)&&status.running){
add(text('otherScan'));
}
switch(status.state){
case states.running:
add(text('running',done.toLocaleString(settings.locale),total.toLocaleString(settings.locale)));
add(status.current?text('current',status.current):'');
break;
case states.done:
add(text('done',status.finishedAt?dateText(status.finishedAt):'',textCount(done)));
break;
case states.cancelled:
add(text('cancelled',status.finishedAt?dateText(status.finishedAt):'',done.toLocaleString(settings.locale),total.toLocaleString(settings.locale)));
break;
case states.interrupted:
add(text('interrupted',done.toLocaleString(settings.locale),total.toLocaleString(settings.locale)));
break;
case states.failed:
add(text('failed'),[settings.classes.error]);
break;
}
if(status.message){
add(status.message,status.state===states.failed||status.state===states.interrupted?[settings.classes.error]:[]);
}
if(status.state!==states.idle&&status.state!==states.failed){
const counts=status.counts??{};
const summary=settings.resultOrder.filter((result)=>Number(counts[result])>0).map((result)=>(settings.results[result]??result)+': '+Number(counts[result]).toLocaleString(settings.locale));
add(summary.length?summary.join(' · '):(status.state===states.done?text('nothingFound'):''));
add(Array.isArray(status.termNames)&&status.termNames.length?text('scopeTerms',status.termNames.join(', ')):text('scopeAll'));
}
lines.pop();
return lines;
}
#renderFindings(status)
{
if(!this.#findings){
return;
}
const findings=Array.isArray(status.findings)?status.findings:[];
const last=findings[findings.length-1];
const key=findings.length+':'+(last?last.postId+'/'+last.termId+'/'+last.result:'')+':'+status.state;
if(key===this.#findingsKey){
return;
}
this.#findingsKey=key;
if(!findings.length||status.state===settings.states.idle){
this.#findings.replaceChildren();
return;
}
const table=element('table',[settings.classes.widefat,settings.classes.striped,settings.classes.findings]);
table.append(element('caption',[],[text('findingsCaption',findings.length)]));
const headRow=element('tr');
for(const label of[text('columnText'),text('columnTerm'),text('columnResult'),text('columnContext')]){
const cell=element('th',[],[label]);
cell.scope='col';
headRow.append(cell);
}
table.append(element('thead',[],[headRow]));
const body=element('tbody');
for(const finding of[...findings].reverse()){
const title=finding.editUrl?element('a',[],[String(finding.title??'')]):element('span',[],[String(finding.title??'')]);
if(finding.editUrl){
title.href=finding.editUrl;
}
body.append(element('tr',[],[
element('td',[],[title]),
element('td',[],[String(finding.term??'')]),
element('td',[],[resultBadge(String(finding.result??''),String(finding.place??''),Number(finding.count)||1)]),
element('td',[],[contextElement(finding.context)]),
]));
}
table.append(body);
this.#findings.replaceChildren(table);
}
}
const findInRecord=function(record,needle)
{
const length=needle.length;
if(!length){
return-1;
}
const usable=(start)=>
{
const before=record.text[start-1]??'';
const after=record.text[start+length]??'';
if(WORD_CHARACTER.test(before)||WORD_CHARACTER.test(after)){
return false;
}
for(let index=start;index<start+length;index++){
if((record.formats[index]??[]).some((format)=>settings.formats.skip.includes(format?.type))){
return false;
}
}
return true;
};
for(const haystack of[record.text,record.text.toLocaleLowerCase(settings.locale)]){
const target=haystack===record.text?needle:needle.toLocaleLowerCase(settings.locale);
if(haystack.length!==record.text.length){
continue;
}
for(let start=haystack.indexOf(target);start!==-1;start=haystack.indexOf(target,start+1)){
if(usable(start)){
return start;
}
}
}
return-1;
};
const insertLink=function(item)
{
const{getBlocks}=wp.data.select('core/block-editor');
const{updateBlockAttributes}=wp.data.dispatch('core/block-editor');
const{create,applyFormat,toHTMLString,RichTextData}=wp.richText;
const attributes={url:item.url};
if(item.target){
attributes.target=item.target;
}
if(item.rel){
attributes.rel=item.rel;
}
const visit=(blocks)=>
{
for(const block of blocks){
if(settings.skipBlocks.includes(block.name)){
continue;
}
const definitions=wp.blocks.getBlockType(block.name)?.attributes??{};
for(const[name,definition]of Object.entries(definitions)){
if(definition?.source!=='rich-text'){
continue;
}
const value=block.attributes[name];
const isData=RichTextData&&value instanceof RichTextData;
const html=isData?value.toHTMLString():(typeof value==='string'?value:'');
if(!html){
continue;
}
const record=create({html});
const start=findInRecord(record,item.text);
if(start===-1){
continue;
}
const updated=applyFormat(record,{type:settings.formats.link,attributes},start,start+item.text.length);
const updatedHtml=toHTMLString({value:updated});
updateBlockAttributes(block.clientId,{[name]:isData?RichTextData.fromHTMLString(updatedHtml):updatedHtml});
return true;
}
if(block.innerBlocks?.length&&visit(block.innerBlocks)){
return true;
}
}
return false;
};
return visit(getBlocks());
};
class EditorSuggestions{
#items;
#request=0;
constructor()
{
this.#items=settings.items??{};
document.addEventListener('click',(event)=>
{
const button=event.target instanceof Element?event.target.closest(`[${settings.attributes.insert}]`):null;
if(button instanceof HTMLButtonElement&&button.closest(`[${settings.attributes.suggestions}]`)){
event.preventDefault();
this.#insert(button);
}
});
let wasSaving=false;
wp.data.subscribe(()=>
{
const editor=wp.data.select('core/editor');
if(!editor){
return;
}
const saving=editor.isSavingPost()&&!editor.isAutosavingPost();
if(wasSaving&&!saving&&editor.didPostSaveRequestSucceed()){
this.#refresh(editor.getCurrentPostId());
}
wasSaving=saving;
});
}
async #refresh(postId)
{
const box=document.querySelector(`[${settings.attributes.suggestions}]`);
if(!box||!postId){
return;
}
const current=++this.#request;
box.setAttribute('aria-busy','true');
try{
const data=await request(settings.actions.suggestions,{[settings.fields.postId]:String(postId)});
if(current!==this.#request){
return;
}
const replacement=parseElement(String(data.html??''));
if(replacement){
document.querySelector(`[${settings.attributes.suggestions}]`)?.replaceWith(replacement);
}
this.#items=data.items??{};
}catch(error){
wp.data.dispatch('core/notices')?.createWarningNotice(error.message,{type:'snackbar'});
}finally{
box.removeAttribute('aria-busy');
}
}
#insert(button)
{
const item=this.#items[button.getAttribute(settings.attributes.insert)??''];
if(!item){
return;
}
const notices=wp.data.dispatch('core/notices');
if(insertLink(item)){
button.disabled=true;
button.textContent=text('insertedButton');
notices?.createSuccessNotice(text('inserted',item.term),{type:'snackbar'});
}else{
notices?.createWarningNotice(text('notFound',item.text),{type:'snackbar'});
}
}
}
if(settings){
if(settings.context===settings.contexts.editor){
if(window.wp?.data&&window.wp?.richText&&window.wp?.blocks){
new EditorSuggestions();
}
}else{
for(const root of document.querySelectorAll(`[${settings.attributes.panel}]`)){
new ScanPanel(root);
}
}
}
