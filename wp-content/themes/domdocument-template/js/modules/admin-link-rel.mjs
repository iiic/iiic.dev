const SETTINGS_ID='ddt-rel-odkazu-nastaveni';
const BOXES='[data-ddt-link-rel]';
const OTHER_ID='ddt-rel-dalsi-hodnoty';
const NOTICE_ID='ddt-rel-delka';
const REL_ID='link_rel';
const XFN_BOX='#linkxfndiv';
const XFN_ME_ID='me';
const XFN_VALUES='input.valinp';
const DISABLED_CLASS='disabled';
const NOTICE_CLASSES=['notice','notice-warning','inline'];
const EVENTS=['click','keyup','input'];
const SEPARATOR=/\s+/;
const settings=readSettings();
const relInput=document.getElementById(REL_ID);
if(settings&&relInput){
const notice=createNotice();
updateOverridden();
checkLength(notice);
for(const type of EVENTS){
document.addEventListener(type,(event)=>{
const input=event.target;
if(!(input instanceof HTMLInputElement)||!input.closest(XFN_BOX+', '+BOXES)){
return;
}
if(input===relInput&&!relInput.readOnly){
return;
}
updateOverridden();
relInput.value=composeRel();
checkLength(notice);
});
}
}
function readSettings()
{
try{
return JSON.parse(document.getElementById(SETTINGS_ID)?.textContent??'null');
}catch{
return null;
}
}
function composeRel()
{
const values=[];
const me=document.getElementById(XFN_ME_ID);
if(me?.checked){
values.push(me.value);
}else{
for(const input of document.querySelectorAll(XFN_BOX+' '+XFN_VALUES)){
if(input.checked&&input.value!==''){
values.push(input.value);
}
}
}
for(const input of boxCheckboxes()){
if(input.checked&&!input.disabled){
values.push(input.value);
}
}
values.push(...split(document.getElementById(OTHER_ID)?.value??''));
return[...new Set(values)].join(' ');
}
function boxCheckboxes()
{
return document.querySelectorAll(BOXES+' input[type="checkbox"]');
}
function split(text)
{
return text.split(SEPARATOR).filter((value)=>value!=='');
}
function updateOverridden()
{
const checkboxes=[...boxCheckboxes()];
const checked=new Set(checkboxes.filter((input)=>input.checked).map((input)=>input.value));
for(const[value,blockers]of Object.entries(settings.overriddenBy??{})){
const off=blockers.some((blocker)=>checked.has(blocker));
for(const input of checkboxes.filter((input)=>input.value===value)){
input.disabled=off;
input.closest('label')?.classList.toggle(DISABLED_CLASS,off);
}
}
}
function createNotice()
{
const notice=document.createElement('div');
notice.id=NOTICE_ID;
notice.classList.add(...NOTICE_CLASSES);
notice.setAttribute('role','alert');
notice.hidden=true;
notice.append(document.createElement('p'));
relInput.after(notice);
return notice;
}
function checkLength(notice)
{
const length=relInput.value.length;
const tooLong=length>settings.maxLength;
notice.hidden=!tooLong;
if(tooLong){
notice.firstElementChild.textContent=settings.texts.tooLong.replace('%1$s',String(length)).replace('%2$s',String(settings.maxLength));
relInput.setAttribute('aria-invalid','true');
relInput.setAttribute('aria-describedby',NOTICE_ID);
}else{
relInput.removeAttribute('aria-invalid');
relInput.removeAttribute('aria-describedby');
}
}
