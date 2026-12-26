const SETTINGS_ID='ddt-view-source-nastaveni';
const FIELDS='#link_url, #link_image, #rss_uri';
const PREFIX=/^\s*(?:view-source:\s*)+(?=\S)/i;
const NOTE_CLASS='description';
const text=readText();
if(text){
document.querySelectorAll(FIELDS).forEach(watch);
}
function readText()
{
try{
return JSON.parse(document.getElementById(SETTINGS_ID)?.textContent??'null')?.text;
}catch{
return null;
}
}
function watch(input)
{
const status=document.createElement('div');
status.setAttribute('role','status');
input.after(status);
input.addEventListener('paste',(event)=>{
const pasted=event.clipboardData?.getData('text/plain')??'';
if(PREFIX.test(pasted)){
event.preventDefault();
insertText(input,pasted.replace(PREFIX,'').trim());
showNote(status);
}
});
input.addEventListener('input',()=>{
const prefix=input.value.match(PREFIX);
status.replaceChildren();
if(prefix){
input.setRangeText('',0,prefix[0].length);
showNote(status);
}
});
}
function insertText(input,value)
{
if(!document.execCommand('insertText',false,value)){
input.setRangeText(value,input.selectionStart,input.selectionEnd,'end');
input.dispatchEvent(new Event('input',{bubbles:true}));
}
}
function showNote(status)
{
const note=document.createElement('p');
note.className=NOTE_CLASS;
note.textContent=text;
status.replaceChildren(note);
}
