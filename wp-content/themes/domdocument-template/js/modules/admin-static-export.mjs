const DIALOGIC_MODULES=['./dialogic/0.2.0/modules/string/hashCode.mjs','./dialogic/0.2.0/dialogic.mjs'];
const SETTINGS_ELEMENT_ID='ddt-static-export-settings';
const LOADED_ATTRIBUTE='data-module-loaded';
const FAILED_ATTRIBUTE='data-module-failed';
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
let Dialogic=null;
const ACTIONS={
USE:'use',
KEEP:'keep',
ANSWER:'answer',
CANCEL:'cancel',
HIDE:'hide',
};
const FIRST_POLL_DELAY=100;
const POLL_AFTER_ANSWER=300;
class StaticExportButton
{
#settings;
#item;
#running=false;
#starting=false;
#timer=0;
#question=null;
#handledQuestions=new Set();
#shownQuestions=new Set();
#commit=null;
#handledCommitMessages=new Set();
constructor(settings,item)
{
this.#settings=settings;
this.#item=item;
item.addEventListener('click',(event)=>this.#onClick(event));
this.#setRunning(Boolean(settings.running));
if(this.#running){
this.#schedule(FIRST_POLL_DELAY);
}
}
#onClick(event)
{
if(this.#starting){
event.preventDefault();
return;
}
if(this.#running||event.defaultPrevented||event.button!==0||event.ctrlKey||event.metaKey||event.shiftKey||event.altKey){
return;
}
event.preventDefault();
this.#start();
}
#start()
{
const s=this.#settings;
this.#starting=true;
this.#item.textContent=s.texts.starting;
const request=this.#post(s.urls.start,{[s.nonceName]:s.nonces.start}).then(({ok,data})=>
{
if(!ok){
throw Object.assign(new Error(data?.message||s.texts.requestFailed),{running:data?.running===true});
}
return data;
});
const state=this.#showCommitDialog(request.then((data)=>String(data.exportId)),s.commitMessage.value);
request.then((data)=>
{
state.exportId=String(data.exportId);
if(!state.edited&&!state.done){
const input=state.input;
const selected=input.selectionStart===0&&input.selectionEnd===input.value.length;
input.value=String(data.commitMessage);
if(selected&&document.activeElement===input){
input.select();
}
}
this.#item.textContent=data.label;
this.#setRunning(true);
this.#schedule(s.interval);
}).catch((error)=>
{
this.#closeCommitDialog(state);
if(error?.running){
this.#setRunning(true);
this.#schedule(FIRST_POLL_DELAY);
return;
}
this.#item.textContent=s.texts.idle;
this.#dialogic(s.texts.startFailed,{body:error?.message||s.texts.requestFailed,requireInteraction:true});
}).finally(()=>
{
this.#starting=false;
});
}
#schedule(delay)
{
clearTimeout(this.#timer);
this.#timer=setTimeout(()=>this.#poll(),delay);
}
#poll()
{
const s=this.#settings;
fetch(s.urls.status,{credentials:'same-origin',cache:'no-store'})
.then((response)=>response.ok?response.json():Promise.reject(response.status))
.then((status)=>
{
this.#item.textContent=status.running?status.label:(status.result||status.label);
const question=status.running?status.question:null;
if(!question){
this.#closeQuestion();
}else if(question.id!==this.#question?.id&&!this.#handledQuestions.has(question.id)){
this.#showQuestion(question);
}
this.#applyCommitMessage(status.running?status.commitMessage:null,status);
this.#setRunning(Boolean(status.running));
if(status.running){
this.#schedule(status.interval||s.interval);
}else if(status.result){
const resultItem=document.querySelector(s.resultSelector);
if(resultItem){
resultItem.textContent=status.result;
}
}
})
.catch(()=>this.#schedule(s.interval*3));
}
#setRunning(running)
{
const s=this.#settings;
this.#running=running;
this.#item.closest('li')?.classList.toggle(s.classes.running,running);
this.#item.href=running?s.urls.log:s.urls.startLink;
}
#showCommitDialog(exportIdPromise,value,exportId=null)
{
const s=this.#settings;
this.#closeCommitDialog();
exportIdPromise.catch(()=>{});
const form=this.#create('form');
const input=this.#create('input');
input.type='text';
input.id=s.classes.commitMessage+'-input';
input.name=s.fields.message;
input.value=value;
input.maxLength=s.commitMessage.maxLength;
input.autocomplete='off';
const label=this.#create('label',s.texts.commitLabel);
label.htmlFor=input.id;
const field=this.#create('p');
field.append(label,input);
const hint=this.#create('p',s.texts.commitHint);
hint.className=s.classes.hint;
const buttons=this.#create('p');
buttons.className=s.classes.buttons;
buttons.append(this.#button(s.texts.commitSubmit,ACTIONS.USE,true),this.#button(s.texts.commitKeep,ACTIONS.KEEP));
const message=this.#create('p');
message.setAttribute('role','status');
form.append(field,hint,buttons,message);
const dialog=this.#openDialog(s.texts.commitTitle,s.classes.commitMessage,form,true);
const state={exportId,exportIdPromise,dialog,input,edited:false,sending:false,done:false};
input.addEventListener('input',()=>
{
state.edited=true;
});
form.addEventListener('submit',(event)=>
{
event.preventDefault();
if(state.sending){
return;
}
const keep=event.submitter instanceof HTMLButtonElement&&event.submitter.value===ACTIONS.KEEP;
state.sending=true;
this.#setDisabled(form,true);
message.textContent=s.texts.sending;
this.#sendCommitMessage(state,keep?null:input.value)
.then(({ok,data})=>
{
if(ok){
this.#closeCommitDialog(state);
return;
}
message.textContent=data?.message||s.texts.failed;
})
.catch(()=>
{
message.textContent=s.texts.failed;
})
.finally(()=>
{
state.sending=false;
if(!state.done){
this.#setDisabled(form,false);
}
if(this.#running){
this.#schedule(POLL_AFTER_ANSWER);
}
});
});
this.#onClosed(dialog,()=>
{
if(this.#commit===state){
this.#commit=null;
}
if(!state.done){
state.done=true;
this.#sendCommitMessage(state,null).catch(()=>{});
}
});
this.#commit=state;
input.focus({preventScroll:true});
input.select();
return state;
}
#sendCommitMessage(state,text)
{
const s=this.#settings;
return state.exportIdPromise.then((exportId)=>
{
this.#handledCommitMessages.add(exportId);
return this.#post(s.urls.commitMessage,{
[s.nonceName]:s.nonces.commitMessage,
[s.fields.exportId]:exportId,
[s.fields.message]:text,
[s.fields.useDefault]:text===null?'1':null,
});
});
}
#applyCommitMessage(wanted,status)
{
const s=this.#settings;
if(wanted){
if(!this.#handledCommitMessages.has(wanted.exportId)&&this.#commit?.exportId!==wanted.exportId){
this.#showCommitDialog(Promise.resolve(wanted.exportId),wanted.value,wanted.exportId);
}
}else if(this.#commit&&this.#commit.exportId!==null&&!this.#commit.sending){
this.#closeCommitDialog();
this.#dialogic(s.texts.commitNotNeeded,{body:status.running?status.label:(status.result||status.label),silent:true});
}
}
#closeCommitDialog(state=this.#commit)
{
if(state){
if(this.#commit===state){
this.#commit=null;
}
state.done=true;
this.#closeDialog(state.dialog);
}
}
#showQuestion(question)
{
const s=this.#settings;
this.#closeQuestion();
const isNotice=question.type===s.types.notice;
const isSecret=question.type===s.types.secret;
const hasInput=isSecret||question.type===s.types.text;
const form=this.#create('form');
const prompt=this.#create('p');
prompt.append(this.#create('code',question.prompt));
form.append(prompt);
let input=null;
if(hasInput){
input=this.#create('input');
input.type=isSecret?'password':'text';
input.autocomplete=isSecret?'new-password':'off';
input.required=true;
input.name=s.fields.answer;
input.setAttribute('aria-label',question.title);
const row=this.#create('p');
row.append(input);
form.append(row);
}
for(const text of[isNotice?s.texts.notice:(isSecret?s.texts.secret:''),isNotice?'':s.texts.reopen]){
if(text){
const note=this.#create('p',text);
note.className=s.classes.hint;
form.append(note);
}
}
const buttons=this.#create('p');
buttons.className=s.classes.buttons;
if(isNotice){
buttons.append(this.#button(s.texts.hide,ACTIONS.HIDE));
}else{
const cancel=this.#button(s.texts.cancel,ACTIONS.CANCEL);
cancel.formNoValidate=true;
buttons.append(this.#button(hasInput?s.texts.submit:s.texts.confirm,ACTIONS.ANSWER,true),cancel);
}
const message=this.#create('p');
message.setAttribute('role','status');
form.append(buttons,message);
const silent=this.#shownQuestions.has(question.id);
this.#shownQuestions.add(question.id);
const dialog=this.#openDialog(question.title,s.classes.question,form,silent);
const state={id:question.id,dialog,closedByScript:false};
form.addEventListener('submit',(event)=>
{
event.preventDefault();
const action=event.submitter instanceof HTMLButtonElement?event.submitter.value:ACTIONS.ANSWER;
if(action===ACTIONS.HIDE){
this.#handledQuestions.add(question.id);
this.#closeQuestion();
return;
}
const fields={[s.nonceName]:s.nonces.answer,[s.fields.question]:question.id};
if(action===ACTIONS.CANCEL){
fields[s.fields.cancel]='1';
}else if(input){
fields[s.fields.answer]=input.value;
}
if(input){
input.value='';
}
this.#setDisabled(form,true);
message.textContent=s.texts.sending;
this.#post(s.urls.answer,fields)
.then(({ok,data})=>
{
if(ok){
this.#handledQuestions.add(question.id);
this.#closeQuestion();
return;
}
message.textContent=data?.message||s.texts.failed;
this.#setDisabled(form,false);
})
.catch(()=>
{
message.textContent=s.texts.failed;
this.#setDisabled(form,false);
})
.finally(()=>this.#schedule(POLL_AFTER_ANSWER));
});
this.#onClosed(dialog,()=>
{
if(this.#question===state){
this.#question=null;
}
if(isNotice&&!state.closedByScript){
this.#handledQuestions.add(question.id);
}
});
this.#question=state;
input?.focus({preventScroll:true});
}
#closeQuestion()
{
const state=this.#question;
if(state){
this.#question=null;
state.closedByScript=true;
this.#closeDialog(state.dialog);
}
}
#openDialog(title,className,content,silent=false)
{
const dialog=this.#dialogic(title,{requireInteraction:true,silent});
dialog.classList.add(className);
const description=document.getElementById(dialog.getAttribute('aria-describedby')??'');
(description??dialog).append(content);
return dialog;
}
#dialogic(title,options)
{
const{scrollX,scrollY}=window;
const dialog=new Dialogic(title,{vibrate:0,...options},this.#settings.dialogicSettingsId);
if(window.scrollX!==scrollX||window.scrollY!==scrollY){
window.scrollTo(scrollX,scrollY);
}
return dialog;
}
#closeDialog(dialog)
{
if(dialog.open){
dialog.close();
}else if(dialog.isConnected){
Dialogic.removeDialogFromList(dialog);
dialog.remove();
}
}
#onClosed(dialog,callback)
{
let called=false;
dialog.addEventListener('close',()=>
{
if(!called){
called=true;
callback();
}
});
}
#post(url,fields)
{
const data=new FormData();
for(const[name,value]of Object.entries(fields)){
if(value!==null&&value!==undefined){
data.append(name,String(value));
}
}
return fetch(url,{method:'POST',body:data,credentials:'same-origin',cache:'no-store'})
.then((response)=>response.json().catch(()=>({})).then((result)=>({ok:response.ok&&result?.success===true,data:result?.data??null})));
}
#create(name,text='')
{
const element=document.createElement(name);
if(text){
element.textContent=text;
}
return element;
}
#button(text,value,primary=false)
{
const s=this.#settings;
const button=this.#create('button',text);
button.type='submit';
button.value=value;
button.className=primary?s.classes.button+' '+s.classes.buttonPrimary:s.classes.button;
return button;
}
#setDisabled(form,disabled)
{
form.querySelectorAll('button, input').forEach((element)=>
{
element.disabled=disabled;
});
}
}
const settingsElement=document.getElementById(SETTINGS_ELEMENT_ID);
const settings=settingsElement?JSON.parse(settingsElement.textContent??''):null;
const item=settings?document.querySelector(settings.selector):null;
if(settings&&item instanceof HTMLAnchorElement){
Promise.all(DIALOGIC_MODULES.map(importVerified))
.then((modules)=>
{
Dialogic=modules[1].Dialogic;
new StaticExportButton(settings,item);
})
.catch((error)=>console.error('Tlačítko statického exportu funguje bez oken (jako bez JavaScriptu):',error));
}
