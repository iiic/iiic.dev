const SETTINGS_ID='ddt-ukazka-vyhledavace-nastaveni';
const FIELD='textarea[name="description"]';
const FIELD_HINT='p.description';
const CLASS='ddt-search-snippet';
const LAYOUT_CLASS=CLASS+'-layout';
const EMPTY_ATTRIBUTE='data-empty';
const TITLE_FONT='22px "Google Sans", Arial, sans-serif';
const TITLE_WIDTH=600;
const TEXT_LENGTH=158;
const ADDRESS_FONT='12px Arial, sans-serif';
const ADDRESS_WIDTH=300;
const ELLIPSIS='...';
const PATH_SEPARATOR=' › ';
const DATE_SEPARATOR=' — ';
const FONT_SAMPLE='aě';
const SLUG_TAG=/%(?:postname|pagename)%/;
const CONTENT_DELAY=400;
const EDITOR_STORE='core/editor';
const ENTITY_STORE='core';
const WRAPPER_BLOCKS=['core/columns','core/column','core/group','core/list'];
const TEXT_BLOCKS=[null,'core/freeform','core/heading','core/html','core/list','core/list-item','core/media-text','core/paragraph','core/preformatted','core/pullquote','core/quote','core/table','core/verse'];
const SEPARATED_TAG=/<\/?(?:table|thead|tfoot|caption|col|colgroup|tbody|tr|td|th|div|dl|dd|dt|ul|ol|li|pre|form|map|area|blockquote|address|style|p|h[1-6]|hr|fieldset|legend|section|article|aside|hgroup|header|footer|nav|figure|figcaption|details|menu|summary)(?=[\s/>])/gi;
const SKIPPED_ELEMENTS='script, style, sup[data-fn]';
const VERBATIM_ELEMENTS='pre, code, kbd, tt';
const settings=readSettings();
const field=document.querySelector(FIELD);
const canvas=document.createElement('canvas').getContext('2d');
canvas.textRendering='geometricPrecision';
if(settings&&field){
const preview=createPreview();
insertPreview(preview.figure);
await document.fonts.load(TITLE_FONT,FONT_SAMPLE).catch(()=>{});
if(window._wpLoadBlockEditor&&window.wp?.data){
await window._wpLoadBlockEditor;
watch(preview,blockEditorPost(window.wp.data));
}else{
watch(preview,classicEditorPost());
}
}
function readSettings()
{
try{
const data=JSON.parse(document.getElementById(SETTINGS_ID)?.textContent??'null');
return typeof data?.address==='string'&&data?.texts?data:null;
}catch{
return null;
}
}
function createPreview()
{
const element=(name,tag,...children)=>{
const node=document.createElement(tag);
node.className=CLASS+'__'+name;
node.append(...children);
return node;
};
const icon=element('icon','div');
if(settings.siteIcon){
const image=new Image();
image.alt='';
image.addEventListener('error',()=>image.remove());
image.src=settings.siteIcon;
icon.append(image);
}
const address=element('address','div');
const title=element('title','div');
const text=element('text','div');
const note=element('note','p',settings.texts.note);
note.classList.add('description');
const figure=document.createElement('figure');
figure.className=CLASS;
figure.append(
element('caption','figcaption',settings.texts.caption),
element('page','div',element('result','div',
element('site','div',icon,element('source','div',element('name','div',settings.siteName),address)),
title,
text,
)),
note,
);
return{figure,address,title,text,date:element('date','span')};
}
function insertPreview(figure)
{
const label=field.closest('label')??field;
const hint=label.nextElementSibling?.matches(FIELD_HINT)?[label.nextElementSibling]:[];
const layout=document.createElement('div');
layout.className=LAYOUT_CLASS;
const column=document.createElement('div');
column.className=LAYOUT_CLASS+'__field';
label.before(layout);
column.append(label,...hint);
layout.append(column,figure);
}
function watch(preview,post)
{
let frame=0;
let timer=0;
let contentStart=null;
const schedule=()=>{
if(!frame){
frame=window.requestAnimationFrame(render);
}
};
field.addEventListener('input',schedule);
post.subscribe(()=>{
schedule();
window.clearTimeout(timer);
timer=window.setTimeout(()=>{
contentStart=null;
schedule();
},CONTENT_DELAY);
});
schedule();
function render()
{
frame=0;
const{title,slug,excerpt,date}=post.read();
fill(preview.title,shorten(settings.title??texturize(plainText(title)),' ',fitsWidth(TITLE_FONT,TITLE_WIDTH)),settings.texts.untitled);
fill(preview.address,shorten(publicAddress(slug),'',fitsWidth(ADDRESS_FONT,ADDRESS_WIDTH)));
const description=plainText(field.value)||plainText(excerpt)||(contentStart??=textStart(post.content()));
const prefix=settings.hasDate&&description!==''?formatDate(date):'';
fill(preview.text,shorten(description,' ',(start)=>prefix.length+start.length<=TEXT_LENGTH),settings.texts.noText);
if(prefix!==''){
fill(preview.date,prefix);
preview.text.prepend(preview.date);
}
}
}
function fill(element,text,placeholder='')
{
element.textContent=text||placeholder;
element.toggleAttribute(EMPTY_ATTRIBUTE,text==='');
}
function blockEditorPost(data)
{
const editor=data.select(EDITOR_STORE);
const read=(name)=>editor.getEditedPostAttribute(name)??'';
return{
read:()=>({
title:read('title'),
slug:read('slug')||slugOf(read('title')),
excerpt:read('excerpt'),
date:editor.isEditedPostDateFloating()?new Date():read('date'),
}),
content:()=>editor.getEditedPostContent(),
subscribe(onChange){
let last=null;
data.subscribe(()=>{
const record=data.select(ENTITY_STORE).getEditedEntityRecord('postType',editor.getCurrentPostType(),editor.getCurrentPostId());
if(record!==last){
last=record;
onChange();
}
});
},
};
}
function classicEditorPost()
{
const value=(id)=>document.getElementById(id)?.value??'';
return{
read:()=>({
title:value('title'),
slug:document.getElementById('editable-post-name-full')?.textContent||slugOf(value('title')),
excerpt:value('excerpt'),
date:[value('aa'),value('mm'),value('jj')].join('-')+'T00:00',
}),
content:()=>{
const visual=window.tinymce?.get('content');
return visual?.initialized&&!visual.isHidden()?visual.getContent():value('content');
},
subscribe(onChange){
document.addEventListener('input',onChange);
document.addEventListener('focusin',onChange);
},
};
}
function slugOf(title)
{
return window.wp?.url?.cleanForSlug?.(title)??'';
}
function publicAddress(slug)
{
const url=settings.address.replace(SLUG_TAG,slug).split(/[?#]/)[0];
const[,origin,path]=/^([a-z]+:\/\/[^/]+)(.*)$/i.exec(url)??[null,url,''];
return[origin,...path.split('/').filter(Boolean).map(decode)].join(PATH_SEPARATOR);
}
function decode(segment)
{
try{
return decodeURIComponent(segment);
}catch{
return segment;
}
}
function plainText(html,change=(text)=>text)
{
const{body}=new DOMParser().parseFromString(html,'text/html');
const nodes=body.ownerDocument.createTreeWalker(body,NodeFilter.SHOW_TEXT);
let text='';
while(nodes.nextNode()){
const{data,parentElement}=nodes.currentNode;
if(!parentElement.closest(SKIPPED_ELEMENTS)){
text+=parentElement.closest(VERBATIM_ELEMENTS)?data:change(data);
}
}
return text.replace(/\s+/g,' ').trim();
}
function texturize(text)
{
const{opening,closing,openingSingle,closingSingle,apostrophe}=settings.quotes;
return text
.replace(/\.\.\./g,'…')
.replace(/``/g,opening)
.replace(/''/g,closing)
.replace(/ \(tm\)/g,' ™')
.replace(/(?<=^|[\s([{"-])'/g,openingSingle)
.replace(/'(?!$|[\s.,:;!?"'(){}[\]-])/g,apostrophe)
.replace(/'/g,closingSingle)
.replace(/(?<=^|[\s([{-])"(?!\s)/g,opening)
.replace(/(?<=\d)"/g,(quote,index,all)=>(all.lastIndexOf(opening,index)>all.lastIndexOf(closing,index)?closing:'″'))
.replace(/"/g,closing)
.replace(/---|(?<=^|\s)--(?=$|\s)/g,'—')
.replace(/(?<!xn)--|(?<=^|\s)-(?=$|\s)/g,'–')
.replace(/\b(0[\d.,]+|[1-9][\d.,]*)x(\d[\d.,]*)\b/g,'$1×$2');
}
function textStart(content)
{
const parser=window.wp?.blockSerializationDefaultParser;
const html=parser&&content.includes('<!-- wp:')?excerptHtml(parser.parse(content)):content;
return plainText(html.replace(SEPARATED_TAG,' $&'),texturize);
}
function excerptHtml(blocks,isInner=false)
{
let html='';
for(const block of blocks){
const isWrapper=WRAPPER_BLOCKS.includes(block.blockName);
if(!(isWrapper||TEXT_BLOCKS.includes(block.blockName))||block.attrs?.metadata?.blockVisibility===false){
continue;
}
if(block.innerBlocks.length===0){
html+=block.innerHTML;
}else if(isWrapper||isInner){
html+=excerptHtml(block.innerBlocks,true);
}else if(block.innerBlocks.every((inner)=>TEXT_BLOCKS.includes(inner.blockName)&&inner.innerBlocks.length===0)){
let index=0;
html+=block.innerContent.map((part)=>part??block.innerBlocks[index++].innerHTML).join('');
}
if(!isInner&&plainText(html).length>TEXT_LENGTH){
break;
}
}
return html;
}
function formatDate(date)
{
const day=new Date(date);
return Number.isNaN(day.getTime())?'':new Intl.DateTimeFormat(document.documentElement.lang||undefined,{dateStyle:'medium'}).format(day)+DATE_SEPARATOR;
}
function fitsWidth(font,limit)
{
return(start,tail)=>{
canvas.font=font;
return canvas.measureText(start+tail).width<=limit;
};
}
function shorten(text,glue,fits)
{
if(fits(text,'')){
return text;
}
const tail=glue+ELLIPSIS;
const parts=glue===''?Array.from(text):text.split(glue);
for(parts.pop();parts.length>0;parts.pop()){
const start=parts.join(glue);
if(fits(start,tail)){
return start+tail;
}
}
return glue===''?ELLIPSIS:shorten(text,'',fits);
}
