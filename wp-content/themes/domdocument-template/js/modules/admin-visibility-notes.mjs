const SETTINGS_ID='ddt-poznamky-viditelnosti';
const OPTION='.editor-post-visibility .components-radio-control__option';
const NOTE_CLASS='ddt-visibility-note';
const NOTE_STYLE={gridColumn:'2',gridRow:'3',margin:'0',paddingBlockStart:'4px',fontSize:'12px',lineHeight:'1.5',color:'#707070'};
const DESCRIBED_BY='aria-describedby';
const notes=readNotes();
let frame=0;
if(notes){
new MutationObserver(schedule).observe(document.body,{childList:true,subtree:true});
schedule();
}
function readNotes()
{
try{
const data=JSON.parse(document.getElementById(SETTINGS_ID)?.textContent??'null');
return data&&typeof data==='object'?data:null;
}catch{
return null;
}
}
function schedule()
{
if(!frame){
frame=window.requestAnimationFrame(addNotes);
}
}
function addNotes()
{
frame=0;
for(const option of document.querySelectorAll(OPTION)){
const input=option.querySelector('input[type="radio"]');
const text=input&&Object.hasOwn(notes,input.value)?notes[input.value]:'';
if(typeof text!=='string'||text===''||option.querySelector(`:scope > .${NOTE_CLASS}`)){
continue;
}
const note=document.createElement('p');
note.className=NOTE_CLASS;
note.id=`${input.id}-${NOTE_CLASS}`;
note.textContent=text;
Object.assign(note.style,NOTE_STYLE);
option.append(note);
input.setAttribute(DESCRIBED_BY,`${input.getAttribute(DESCRIBED_BY)??''} ${note.id}`.trim());
}
}
