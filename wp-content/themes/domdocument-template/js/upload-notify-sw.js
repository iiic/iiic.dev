'use strict';
const DEFAULT_TAG='ddt-upload';
const FALLBACK_TITLE='Nový soubor na webu';
const BODY_LIMIT=1000;
const ACTIONS_LIMIT=2;
self.addEventListener('install',()=>
{
self.skipWaiting();
});
self.addEventListener('activate',(event)=>
{
event.waitUntil(self.clients.claim());
});
const readPayload=function(data)
{
if(!data){
return{};
}
try{
const value=data.json();
return value&&typeof value==='object'?value:{};
}catch{
return{body:data.text()};
}
};
const httpsUrl=function(value)
{
try{
const url=new URL(String(value??''));
return url.protocol==='https:'?url.href:'';
}catch{
return'';
}
};
const readActions=function(value)
{
return(Array.isArray(value)?value:[])
.map((item,index)=>({action:String(index),title:typeof item?.title==='string'?item.title.trim():'',url:httpsUrl(item?.url)}))
.filter((item)=>item.title!==''&&item.url!=='')
.slice(0,ACTIONS_LIMIT);
};
self.addEventListener('push',(event)=>
{
const payload=readPayload(event.data);
const actions=readActions(payload.actions);
const title=typeof payload.title==='string'&&payload.title.trim()!==''?payload.title:FALLBACK_TITLE;
const options={
body:typeof payload.body==='string'?payload.body.slice(0,BODY_LIMIT):'',
tag:typeof payload.tag==='string'&&payload.tag!==''?payload.tag:DEFAULT_TAG,
renotify:true,
data:{url:httpsUrl(payload.url),actions:Object.fromEntries(actions.map((item)=>[item.action,item.url]))},
actions:actions.map(({action,title})=>({action,title})),
timestamp:Number.isInteger(payload.time)?payload.time*1000:Date.now(),
};
const icon=httpsUrl(payload.icon);
if(icon){
options.icon=icon;
}
event.waitUntil(self.registration.showNotification(title,options));
});
self.addEventListener('notificationclick',(event)=>
{
event.notification.close();
const url=httpsUrl(event.action?event.notification.data?.actions?.[event.action]:event.notification.data?.url);
if(url){
event.waitUntil(self.clients.openWindow(url));
}
});
