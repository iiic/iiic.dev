const SETTINGS_ID='ddt-pripravujeme-nastaveni';
const EDITOR_STORE='core/editor';
const DATE_WRAPPER='.editor-change-status__publish-date-wrapper';
const CONTAINER_CLASS='ddt-upcoming-articles';
const CONTAINER_MARGIN='16px';
const PUBLISH_LINK='wp:action-publish';
const settings=readSettings();
const wp=window.wp;
if(settings&&wp?.plugins&&wp?.editor?.PluginPrePublishPanel&&wp?.element?.createPortal&&wp?.components?.CheckboxControl&&wp?.data){
wp.plugins.registerPlugin(settings.plugin,{render:Plugin});
}
function readSettings()
{
try{
const data=JSON.parse(document.getElementById(SETTINGS_ID)?.textContent??'null');
return typeof data?.plugin==='string'&&Array.isArray(data?.postTypes)&&data?.metaKeys&&data?.texts?data:null;
}catch{
return null;
}
}
function h(...args)
{
return wp.element.createElement(...args);
}
function Plugin()
{
const{allowed,scheduling}=wp.data.useSelect((select)=>{
const editor=select(EDITOR_STORE);
return{
allowed:settings.postTypes.includes(editor.getCurrentPostType())&&Boolean(editor.getCurrentPost()?._links?.[PUBLISH_LINK]),
scheduling:editor.isEditedPostBeingScheduled(),
};
},[]);
if(!allowed){
return null;
}
return h(wp.element.Fragment,null,
h(StatusPopoverControls),
scheduling?h(wp.editor.PluginPrePublishPanel,{title:settings.texts.panel,initialOpen:true,className:CONTAINER_CLASS},h(Controls)):null,
);
}
function StatusPopoverControls()
{
const[target,setTarget]=wp.element.useState(null);
wp.element.useEffect(()=>{
let container=null;
let frame=0;
const sync=()=>{
frame=0;
const wrapper=document.querySelector(DATE_WRAPPER);
if(wrapper?container?.parentElement===wrapper:container===null){
return;
}
container?.remove();
container=null;
if(wrapper){
container=document.createElement('div');
container.className=CONTAINER_CLASS;
container.style.marginTop=CONTAINER_MARGIN;
wrapper.append(container);
}
setTarget(container);
};
const schedule=()=>{
if(!frame){
frame=window.requestAnimationFrame(sync);
}
};
const observer=new MutationObserver(schedule);
observer.observe(document.body,{childList:true,subtree:true});
schedule();
return()=>{
observer.disconnect();
window.cancelAnimationFrame(frame);
container?.remove();
};
},[]);
return target?wp.element.createPortal(h(Controls),target):null;
}
function Controls()
{
const{meta,fingerprint,contentChanged}=wp.data.useSelect((select)=>{
const editor=select(EDITOR_STORE);
return{
meta:editor.getEditedPostAttribute('meta')??{},
fingerprint:String(editor.getCurrentPostAttribute(settings.restField)??''),
contentChanged:editor.hasChangedContent(),
};
},[]);
const{editPost}=wp.data.useDispatch(EDITOR_STORE);
const revealTitle=Boolean(meta[settings.metaKeys.revealTitle]);
const revealFingerprint=Boolean(meta[settings.metaKeys.revealFingerprint]);
const unlisted=Boolean(meta[settings.metaKeys.unlisted]);
const setMeta=(key,value)=>editPost({meta:{[key]:Boolean(value)}});
let fingerprintHelp=settings.texts.revealFingerprintHelp;
if(unlisted){
fingerprintHelp=settings.texts.unlisted;
}else if(!revealTitle){
fingerprintHelp=settings.texts.fingerprintNeedsTitle;
}else if(revealFingerprint&&fingerprint!==''){
fingerprintHelp=format(settings.texts.fingerprint,fingerprint)+(contentChanged?' '+settings.texts.fingerprintChanged:'');
}
const{CheckboxControl}=wp.components;
return h(wp.element.Fragment,null,
h(CheckboxControl,{
label:settings.texts.revealTitle,
help:unlisted?settings.texts.unlisted:settings.texts.revealTitleHelp,
checked:revealTitle,
disabled:unlisted,
onChange:(value)=>setMeta(settings.metaKeys.revealTitle,value),
}),
h(CheckboxControl,{
label:settings.texts.revealFingerprint,
help:fingerprintHelp,
checked:revealFingerprint,
disabled:unlisted||!revealTitle,
onChange:(value)=>setMeta(settings.metaKeys.revealFingerprint,value),
}),
);
}
function format(text,...values)
{
let index=0;
return String(text).replace(/%s/g,()=>String(values[index++]??''));
}
