const FIELD='ddt-unlisted';
const META_KEY='varsMetaUnlisted';
const SETTINGS_ID='ddt-neverejne-nastaveni';
const EDITOR_STORE='core/editor';
const PUBLISH_LINK='wp:action-publish';
const PRIVATE='private';
const PUBLIC='public';
const CONTROL='.editor-post-visibility';
const RADIO_GROUP='fieldset.components-radio-control';
const OPTION='.components-radio-control__option';
const DESCRIPTION='.components-radio-control__option-description';
const PANEL_TOGGLE='.editor-post-publish-panel .components-panel__body-toggle';
const PANEL_LINK_CLASS='editor-post-publish-panel__link';
const OWN_CLASS='ddt-unlisted';
export default{
[FIELD]:{
getValue:({item})=>Boolean(item?.meta?.[META_KEY]),
setValue:({value})=>({meta:{[META_KEY]:Boolean(value)}}),
isVisible:(item)=>item?.status!==PRIVATE&&Boolean(item?._links?.[PUBLISH_LINK]),
render:({item,field})=>item?.meta?.[META_KEY]&&item.status!==PRIVATE?field.label:null,
},
};
const settings=readSettings();
const wp=window.wp;
if(settings&&wp?.plugins&&wp?.element?.createPortal&&wp?.components?.RadioControl&&wp?.data&&wp?.i18n){
wp.plugins.registerPlugin(settings.plugin,{render:Plugin});
}
function readSettings()
{
try{
const data=JSON.parse(document.getElementById(SETTINGS_ID)?.textContent??'null');
return typeof data?.plugin==='string'&&Array.isArray(data?.postTypes)?data:null;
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
const{allowed,unlisted,visibility}=wp.data.useSelect((select)=>{
const editor=select(EDITOR_STORE);
return{
allowed:settings.postTypes.includes(editor.getCurrentPostType())&&Boolean(editor.getCurrentPost()?._links?.[PUBLISH_LINK]),
unlisted:Boolean(editor.getEditedPostAttribute('meta')?.[META_KEY]),
visibility:editor.getEditedPostVisibility(),
};
},[]);
const{group,container,choice,panelLink}=usePanel(allowed);
usePanelTitle(panelLink,unlisted&&visibility===PUBLIC);
return container?wp.element.createPortal(h(Visibility,{group,choice,unlisted}),container):null;
}
function usePanel(allowed)
{
const[panel,setPanel]=wp.element.useState({});
wp.element.useEffect(()=>{
if(!allowed){
return undefined;
}
let current={};
let frame=0;
const sync=()=>{
frame=0;
const next={...current};
const group=document.querySelector(CONTROL)?.querySelector(`${RADIO_GROUP}:not( .${OWN_CLASS} ${RADIO_GROUP} )`)??null;
if(group!==(current.group??null)){
restore(current);
next.group=group;
next.container=group&&canReplace(group)?replace(group):null;
}
next.choice=group?choiceOf(group):'';
next.panelLink=findPanelLink();
if(Object.keys(next).some((key)=>next[key]!==current[key])){
current=next;
setPanel(next);
}
};
const schedule=()=>{
if(!frame){
frame=window.requestAnimationFrame(sync);
}
};
const observer=new MutationObserver(schedule);
observer.observe(document.body,{childList:true,subtree:true});
document.body.addEventListener('change',schedule);
schedule();
return()=>{
observer.disconnect();
document.body.removeEventListener('change',schedule);
window.cancelAnimationFrame(frame);
restore(current);
setPanel({});
};
},[allowed]);
return panel;
}
function optionsOf(group)
{
return Array.from(group.querySelectorAll(OPTION),(option)=>({
input:option.querySelector('input[type="radio"]'),
label:option.querySelector('label')?.textContent??'',
description:option.querySelector(DESCRIPTION)?.textContent||undefined,
})).filter(({input})=>input!==null).map((option)=>({value:option.input.value,...option}));
}
function canReplace(group)
{
return optionsOf(group).some(({value})=>value===PUBLIC);
}
function choiceOf(group)
{
return optionsOf(group).find(({input})=>input.checked)?.value??'';
}
function replace(group)
{
const container=document.createElement('div');
container.className=OWN_CLASS;
group.before(container);
group.style.display='none';
return container;
}
function restore({group,container})
{
if(container){
container.remove();
group.style.display='';
}
}
function Visibility({group,choice,unlisted})
{
const{editPost}=wp.data.useDispatch(EDITOR_STORE);
const options=optionsOf(group);
const choose=(value)=>{
const isUnlisted=value===settings.visibility;
const input=options.find((option)=>option.value===(isUnlisted?PUBLIC:value))?.input;
if(input&&!input.checked){
input.click();
}
editPost({meta:{[META_KEY]:isUnlisted}});
};
return h(wp.components.RadioControl,{
label:group.querySelector('legend')?.textContent??'',
hideLabelFromVision:true,
options:options.flatMap(({value,label,description})=>[
{value,label,description},
...(value===PUBLIC?[{value:settings.visibility,label:settings.label,description:settings.description}]:[]),
]),
selected:unlisted&&choice===PUBLIC?settings.visibility:choice,
onChange:choose,
});
}
function findPanelLink()
{
const title=wp.i18n.__('Visibility:');
for(const toggle of document.querySelectorAll(PANEL_TOGGLE)){
if(toggle.textContent.startsWith(title)){
return toggle.querySelector(`.${PANEL_LINK_CLASS}:not( .${OWN_CLASS} )`);
}
}
return null;
}
function usePanelTitle(panelLink,isShown)
{
wp.element.useLayoutEffect(()=>{
if(!panelLink||!isShown){
return undefined;
}
const link=document.createElement('span');
link.className=`${PANEL_LINK_CLASS} ${OWN_CLASS}`;
link.textContent=settings.label;
panelLink.after(link);
panelLink.style.display='none';
return()=>{
link.remove();
panelLink.style.display='';
};
},[panelLink,isShown]);
}
