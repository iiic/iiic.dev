const SETTINGS_ID='ddt-format-prispevku-nastaveni';
const EDITOR_STORE='core/editor';
const PANEL_ROW_CLASS='components-panel__row';
const CORE_FORMATS={
aside:'Aside',
audio:'Audio',
chat:'Chat',
gallery:'Gallery',
image:'Image',
link:'Link',
quote:'Quote',
standard:'Standard',
status:'Status',
video:'Video',
};
const settings=readSettings();
const wp=window.wp;
if(settings&&wp?.plugins&&wp?.editor?.PluginPostStatusInfo&&wp?.components?.Dropdown&&wp?.components?.RadioControl&&wp?.components?.__experimentalHStack&&wp?.data&&wp?.i18n){
wp.plugins.registerPlugin(settings.plugin,{render:Plugin});
}
function readSettings()
{
try{
const data=JSON.parse(document.getElementById(SETTINGS_ID)?.textContent??'null');
return typeof data?.plugin==='string'&&Array.isArray(data?.formats)&&typeof data?.format==='string'&&typeof data?.label==='string'?data:null;
}catch{
return null;
}
}
function h(...args)
{
return wp.element.createElement(...args);
}
function formatOptions(current)
{
const values=new Set([...settings.formats,settings.standard,settings.format,current]);
const collator=new Intl.Collator(document.documentElement.lang||undefined);
return[...values]
.filter((value)=>value===settings.format||Object.hasOwn(CORE_FORMATS,value))
.map((value)=>({
value,
label:value===settings.format?settings.label:wp.i18n.__(CORE_FORMATS[value]),
}))
.sort((a,b)=>collator.compare(a.label,b.label));
}
function Plugin()
{
const{__,sprintf}=wp.i18n;
const format=wp.data.useSelect((select)=>select(EDITOR_STORE).getEditedPostAttribute(settings.field)??settings.standard,[]);
const{editPost}=wp.data.useDispatch(EDITOR_STORE);
const[anchor,setAnchor]=wp.element.useState(null);
const popoverProps=wp.element.useMemo(()=>({anchor,placement:'left-start',offset:36,shift:true}),[anchor]);
wp.element.useLayoutEffect(()=>{
const row=anchor?.parentElement;
if(row?.classList.contains(PANEL_ROW_CLASS)){
row.style.marginTop='0';
row.style.minHeight='0';
}
},[anchor]);
const options=formatOptions(format);
const current=options.find((option)=>option.value===format);
const PopoverHeader=wp.blockEditor?.__experimentalInspectorPopoverHeader;
return h(wp.editor.PluginPostStatusInfo,null,
h(wp.components.__experimentalHStack,{className:'editor-post-panel__row',ref:setAnchor},
h('div',{className:'editor-post-panel__row-label'},__('Format')),
h('div',{className:'editor-post-panel__row-control'},
h(wp.components.Dropdown,{
popoverProps,
contentClassName:'editor-post-format__dialog',
focusOnMount:true,
renderToggle:({isOpen,onToggle})=>h(wp.components.Button,{
size:'compact',
variant:'tertiary',
'aria-expanded':isOpen,
'aria-label':sprintf(__('Change format: %s'),current?.label??format),
onClick:onToggle,
},current?.label??format),
renderContent:({onClose})=>h('div',{className:'editor-post-format__dialog-content'},
PopoverHeader?h(PopoverHeader,{title:__('Format'),onClose}):null,
h('div',{className:'editor-post-format'},
h(wp.components.RadioControl,{
className:'editor-post-format__options',
label:__('Post Format'),
selected:format,
onChange:(value)=>editPost({[settings.field]:value}),
options,
hideLabelFromVision:true,
}),
),
),
}),
),
),
);
}
