const SELECT_ID='varsOptionCommentService';
const SERVICES_ATTRIBUTE='data-comment-services';
const WP_OPTIONS_ATTRIBUTE='data-wp-options';
const HIDDEN_CLASS='hidden';
const FORM_CONTROLS='input:not([type="hidden"]), select, textarea';
const select=document.getElementById(SELECT_ID);
const namesOf=(list)=>(list??'').split(' ').filter(Boolean);
const setShown=function(element,shown)
{
element.classList.remove(HIDDEN_CLASS);
element.style.display=shown?'':'none';
};
const isShown=(element)=>element.getClientRects().length>0;
const partsOf=function(name)
{
const control=document.getElementById(name);
if(!control||!control.closest('td')){
return[];
}
const parts=new Set();
for(const element of[control,...document.querySelectorAll(`label[for="${CSS.escape(name)}"]`)]){
parts.add(element.closest('li, p')??element.closest('label')??element);
}
for(const part of[...parts]){
if(part.nextElementSibling?.tagName==='BR'){
parts.add(part.nextElementSibling);
}
}
return[...parts];
};
if(select instanceof HTMLSelectElement){
const selectRow=select.closest('tr');
const serviceElements=[...document.querySelectorAll(`[${SERVICES_ATTRIBUTE}]`)];
const serviceRows=[...new Set(serviceElements.filter((element)=>element.matches(FORM_CONTROLS)).map((element)=>element.closest('tr')).filter(Boolean))];
if(selectRow?.parentElement){
selectRow.parentElement.prepend(selectRow);
selectRow.after(...serviceRows);
}
const managedOptions=[...new Set([...select.options].flatMap((option)=>namesOf(option.getAttribute(WP_OPTIONS_ATTRIBUTE))))];
const optionParts=new Map(managedOptions.map((name)=>[name,partsOf(name)]));
const managedRows=[...new Set([...optionParts.values()].flat().map((part)=>part.closest('tr')).filter(Boolean))];
const apply=function()
{
const service=select.value;
const usedOptions=new Set(namesOf(select.selectedOptions[0]?.getAttribute(WP_OPTIONS_ATTRIBUTE)));
const shownParts=new Set(managedOptions.filter((name)=>usedOptions.has(name)).flatMap((name)=>optionParts.get(name)));
for(const element of serviceElements){
setShown(element.matches(FORM_CONTROLS)?element.closest('tr')??element:element,namesOf(element.getAttribute(SERVICES_ATTRIBUTE)).includes(service));
}
for(const row of managedRows){
setShown(row,true);
for(const list of row.querySelectorAll('ul')){
setShown(list,true);
}
}
for(const part of[...optionParts.values()].flat()){
setShown(part,shownParts.has(part));
}
for(const row of managedRows){
for(const list of row.querySelectorAll('ul')){
setShown(list,[...list.children].some(isShown));
}
setShown(row,[...row.querySelectorAll(FORM_CONTROLS)].some(isShown));
}
};
select.addEventListener('change',apply);
apply();
}
