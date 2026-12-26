const SETTINGS_ELEMENT_ID='ddt-ankety-nastaveni';
const DIALOGIC_MODULES=['./dialogic/0.2.1/modules/string/hashCode.mjs','./dialogic/0.2.1/dialogic.mjs'];
const LOADED_ATTRIBUTE='data-module-loaded';
const FAILED_ATTRIBUTE='data-module-failed';
const CONFIRM_VALUE='yes';
const RESPONSE_VERSION=1;
const ACTION_RESET='reset';
const SHARE_PROPERTY='--ddt-poll-share';
const settings=(()=>
{
try{
const data=JSON.parse(document.getElementById(SETTINGS_ELEMENT_ID)?.textContent??'null');
return data?.texts&&data?.attributes&&data?.classes?data:null;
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
const plural=function(forms,count)
{
const form=count===1?forms[0]:(count>=2&&count<=4?forms[1]:forms[2]);
return String(form??'%s').replace('%s',count.toLocaleString(settings.locale));
};
const dateText=(seconds)=>new Intl.DateTimeFormat(settings.locale,{dateStyle:'medium',timeStyle:'short'}).format(new Date(seconds*1000));
const element=function(tagName,classNames=[],content=[])
{
const node=document.createElement(tagName);
const classes=classNames.filter(Boolean);
if(classes.length){
node.className=classes.join(' ');
}
node.append(...[content].flat(Infinity).filter((part)=>part!==null&&part!==undefined&&part!==''));
return node;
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
const initAnswers=function()
{
const list=document.querySelector('['+settings.attributes.answers+']');
if(!list){
return;
}
const rowAttribute=settings.attributes.row;
const actions=settings.rowActions;
const addButton=document.querySelector('['+rowAttribute+'="'+actions.add+'"]');
const template=list.lastElementChild?.cloneNode(true);
const rows=()=>[...list.children];
const renumber=()=>
{
rows().forEach((row,index)=>
{
for(const input of row.querySelectorAll('input[name]')){
input.name=input.name.replace(/^([^[]+)\[\d+\]/,'$1['+index+']');
}
const label=row.querySelector('label > span');
if(label){
label.textContent=text('answerLabel',index+1);
}
const up=row.querySelector('['+rowAttribute+'="'+actions.up+'"]');
const down=row.querySelector('['+rowAttribute+'="'+actions.down+'"]');
if(up){
up.disabled=index===0;
}
if(down){
down.disabled=index===list.children.length-1;
}
});
if(addButton){
addButton.disabled=list.children.length>=Number(settings.answersLimit);
}
};
const newRow=()=>
{
const row=template.cloneNode(true);
for(const input of row.querySelectorAll('input')){
input.value='';
}
for(const button of row.querySelectorAll('['+rowAttribute+']')){
button.hidden=false;
}
return row;
};
for(const button of document.querySelectorAll('['+rowAttribute+']')){
button.hidden=false;
}
list.addEventListener('click',(event)=>
{
const button=event.target instanceof Element?event.target.closest('['+rowAttribute+']'):null;
const row=button?.closest('li');
if(!button||!row||row.parentElement!==list){
return;
}
const action=button.getAttribute(rowAttribute);
if(action===actions.up&&row.previousElementSibling){
list.insertBefore(row,row.previousElementSibling);
}else if(action===actions.down&&row.nextElementSibling){
list.insertBefore(row.nextElementSibling,row);
}else if(action===actions.remove){
if(list.children.length>1){
const focusTarget=row.nextElementSibling??row.previousElementSibling;
row.remove();
focusTarget?.querySelector('input[type="text"]')?.focus();
}else{
for(const input of row.querySelectorAll('input')){
input.value='';
}
}
}else{
return;
}
renumber();
if(action!==actions.remove){
button.focus();
}
});
addButton?.addEventListener('click',()=>
{
if(!template||list.children.length>=Number(settings.answersLimit)){
return;
}
const row=newRow();
list.append(row);
renumber();
row.querySelector('input[type="text"]')?.focus();
});
renumber();
};
const adminToken=async function(reset)
{
const body=new URLSearchParams({action:settings.action,[settings.nonceName]:settings.nonce,[settings.fieldPoll]:String(settings.pollId)});
if(reset){
body.set(settings.fieldReset,'1');
}
const response=await fetch(settings.ajaxUrl,{method:'POST',body,credentials:'same-origin'});
const data=await response.json().catch(()=>null);
if(!data?.success||typeof data.data?.token!=='string'||typeof data.data?.endpoint!=='string'){
throw new Error(String(data?.data?.message??response.status));
}
return data.data;
};
const callApi=async function(reset)
{
const{token,endpoint}=await adminToken(reset);
let response;
try{
response=await fetch(endpoint,reset
?{method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify({action:ACTION_RESET,poll:settings.poll}),cache:'no-store'}
:{headers:{Authorization:'Bearer '+token},cache:'no-store'});
}catch{
throw new Error(text('network'));
}
const data=await response.json().catch(()=>null);
if(!response.ok){
throw new Error(data?.error==='not-migrated'?text('notMigrated'):String(data?.message??response.status));
}
if(data?.version!==RESPONSE_VERSION){
throw new Error(text('versionMismatch'));
}
return data;
};
const bar=function(share)
{
const node=element('span',[settings.classes.bar]);
node.style.setProperty(SHARE_PROPERTY,String(share));
return node;
};
const renderReport=function(data)
{
const poll=Array.isArray(data.polls)?data.polls.find((item)=>item?.poll===settings.poll):null;
if(!poll){
return[element('p',[],[text('notOnApi')])];
}
const content=[];
const answerTexts=new Map(settings.answers.map((answer)=>[answer.id,answer.text]));
const ballots=Number(poll.ballots)||0;
const percent=new Intl.NumberFormat(settings.locale,{style:'percent',maximumFractionDigits:1});
const answerText=(id)=>answerTexts.get(id)??text('removedAnswer',id);
if(Number(poll.revision)<Number(settings.revision)){
content.push(element('p',[settings.classes.muted],[text('olderOnApi')]));
}
content.push(element('p',[],[ballots>0?plural(settings.texts.ballots,ballots):text('noVotes')]));
const table=element('table',[settings.classes.table,settings.classes.resultsTable]);
table.append(element('thead',[],[element('tr',[],[element('th',[],[text('answer')]),element('th',[],[text('votes')]),element('th',[],[text('share')])])]));
const body=element('tbody');
for(const id of Array.isArray(poll.answers)?poll.answers:[]){
const votes=Number(poll.votes?.[id])||0;
const share=ballots>0?Math.min(1,votes/ballots):0;
body.append(element('tr',[],[
element('td',[],[answerText(id)]),
element('td',[],[votes.toLocaleString(settings.locale)]),
element('td',[],[percent.format(share),' ',bar(share)]),
]));
}
table.append(body);
content.push(table);
content.push(element('h4',[],[text('records')]));
const records=Array.isArray(poll.records)?poll.records:[];
if(poll.storage!=='records'&&records.length===0){
content.push(element('p',[settings.classes.muted],[text('recordsNone')]));
}else if(records.length===0){
content.push(element('p',[settings.classes.muted],[text('recordsEmpty')]));
}else{
if(Number(poll.recordsTotal)>records.length){
content.push(element('p',[settings.classes.muted],[text('recordsTruncated',records.length.toLocaleString(settings.locale),Number(poll.recordsTotal).toLocaleString(settings.locale))]));
}
const recordsTable=element('table',[settings.classes.table,settings.classes.resultsTable]);
recordsTable.append(element('thead',[],[element('tr',[],[element('th',[],[text('time')]),element('th',[],[text('chosen')]),element('th',[],[text('user')]),element('th',[],[text('verification')])])]));
const recordsBody=element('tbody');
for(const record of records){
recordsBody.append(element('tr',[],[
element('td',[],[record.createdAt?dateText(Number(record.createdAt)):'']),
element('td',[],[(Array.isArray(record.answers)?record.answers:[]).map(answerText).join(', ')]),
element('td',[],[record.userName||record.user||text('anonymous')]),
element('td',[],[settings.verificationLabels?.[record.verification]??String(record.verification??'')]),
]));
}
recordsTable.append(recordsBody);
content.push(recordsTable);
}
return content;
};
const initResults=function()
{
const box=document.querySelector('['+settings.attributes.results+']');
if(!box){
return;
}
const output=element('div');
const status=element('p',[],[]);
status.setAttribute('role','status');
const refresh=element('button',[settings.classes.button],[text('refresh')]);
refresh.type='button';
const reset=element('button',[settings.classes.button,settings.classes.buttonDelete],[text('reset')]);
reset.type='button';
reset.hidden=!settings.canReset;
box.replaceChildren(output,status,element('p',[],[refresh,' ',reset]));
const load=async(message='')=>
{
refresh.disabled=true;
reset.disabled=true;
status.textContent=text('loading');
status.classList.remove(settings.classes.error);
try{
output.replaceChildren(...renderReport(await callApi(false)));
status.textContent=message;
}catch(error){
status.textContent=text('error',error instanceof Error?error.message:String(error));
status.classList.add(settings.classes.error);
}finally{
refresh.disabled=false;
reset.disabled=false;
}
};
refresh.addEventListener('click',()=>load());
reset.addEventListener('click',async()=>
{
let confirmed=false;
try{
confirmed=await confirmDialog(text('resetTitle'),text('resetMessage'),text('resetConfirm'));
}catch(error){
status.textContent=text('error',error instanceof Error?error.message:String(error));
status.classList.add(settings.classes.error);
return;
}
if(!confirmed){
return;
}
reset.disabled=true;
try{
await callApi(true);
await load(text('resetDone'));
}catch(error){
status.textContent=text('error',error instanceof Error?error.message:String(error));
status.classList.add(settings.classes.error);
reset.disabled=false;
}
});
load();
};
if(settings){
initAnswers();
initResults();
}
