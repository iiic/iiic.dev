(function(wp,settings)
{
'use strict';
if(!wp?.blocks||!wp?.element||!settings?.name){
return;
}
const h=wp.element.createElement;
const{SelectControl,PanelBody,Placeholder,Spinner,ExternalLink}=wp.components;
const{InspectorControls,useBlockProps}=wp.blockEditor;
const{useSelect}=wp.data;
const ServerSideRender=wp.serverSideRender;
const text=(key)=>String(settings.texts?.[key]??key);
const pollLabel=function(poll)
{
const title=String(poll?.title?.raw??poll?.title?.rendered??'').replace(/<[^>]*>/g,'').trim();
return(title!==''?title:text('untitled'))+(poll.status==='publish'?'':' '+text('draft'));
};
const PollSelect=function(props)
{
const{polls,attributes,setAttributes,hideLabel}=props;
return h(SelectControl,{
label:text('choose'),
hideLabelFromVision:Boolean(hideLabel),
value:String(attributes[settings.attribute]||0),
options:[{value:'0',label:text('none')}].concat(polls.map((poll)=>({value:String(poll.id),label:pollLabel(poll)}))),
onChange:(value)=>setAttributes({[settings.attribute]:Number(value)||0}),
__nextHasNoMarginBottom:true,
__next40pxDefaultSize:true,
});
};
const Links=function(props)
{
const pollId=Number(props.pollId)||0;
return h('p',null,
pollId>0?h(ExternalLink,{href:settings.editUrl+String(pollId)},text('edit')):null,
pollId>0&&settings.canCreate?' · ':null,
settings.canCreate?h(ExternalLink,{href:settings.newUrl},text('create')):null
);
};
const Edit=function(props)
{
const{attributes,setAttributes}=props;
const pollId=Number(attributes[settings.attribute])||0;
const blockProps=useBlockProps();
const{polls,loading}=useSelect((select)=>
{
const core=select('core');
const query={per_page:100,status:['publish','draft','pending','future','private'],orderby:'date',order:'desc',context:'edit',_fields:['id','title','status']};
return{
polls:core.getEntityRecords('postType',settings.postType,query)??[],
loading:!core.hasFinishedResolution('getEntityRecords',['postType',settings.postType,query]),
};
},[]);
const inspector=h(InspectorControls,null,
h(PanelBody,{title:text('title')},
h(PollSelect,{polls,attributes,setAttributes}),
h('p',null,text('help')),
h(Links,{pollId})
)
);
if(pollId<=0){
return h('div',blockProps,
inspector,
h(Placeholder,{icon:'chart-bar',label:text('title'),instructions:polls.length||loading?text('help'):text('noPolls')},
loading?h(Spinner):(polls.length?h(PollSelect,{polls,attributes,setAttributes,hideLabel:false}):null),
h(Links,{pollId})
)
);
}
return h('div',blockProps,
inspector,
ServerSideRender?h(ServerSideRender,{block:settings.name,attributes:{[settings.attribute]:pollId}}):h('p',null,text('title')+' #'+String(pollId))
);
};
wp.blocks.registerBlockType(settings.name,{
edit:Edit,
save:()=>null,
});
})(window.wp,window.ddtPollBlockSettings);
