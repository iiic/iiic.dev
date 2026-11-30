/**
* @private
* @module NotificPrivate
* @classdesc Create browser native Notification or as a substitute page element notification (depends of settings) - private part
* @author ic < ic.czech@gmail.com >
* @see https://iiic.dev/notific
* @license https://creativecommons.org/licenses/by-sa/4.0/legalcode.cs CC BY-SA 4.0
* @since Q2 2020
* @version 0.3
* @readonly
*/
const NotificPrivate=class
{
static TYPE_STRING='String';
static LINK_NODE_NAME='LINK';
static INPUT_NODE_NAME='INPUT';
static LABEL_NODE_NAME='LABEL';
static PICTURE_NODE_NAME='PICTURE';
static IMAGE_NODE_NAME='IMG';
static BR_NODE_NAME='BR';
static NOTIFIC_ID_STARTS_ON=1;
settings={
initAskForPermissions:false,
onTheFlyAskForPermissions:false,
permissionRequestTimeout:8,
autoCloseAfter:15,
elementsOrNotificationStrategy:Notific.COMBINE_BY_DOCUMENT_VISIBILITY,
browserNotificationsPossible:null,
rootElementId:'notific-root',
askForPermissionsId:'get-notification-permission',
resultSnippetElements:{
title:'STRONG',
alert:'SPAN',
body:'SPAN',
hostname:'SMALL',
},
structure:[
'title',
'br',
'image',
'body',
'hostname'
],
resultSnippetBehaviour:{
allowLineBreak:true,
flashIdPrefix:'notific-',
titleSuffix:'-title',
bodySuffix:'-body',
defaultImage:{
src:null,
width:80,
height:80
}
},
texts:{
defaultImageAlt:'default notification image',
askPermissionsResultSuccess:'Now you can receive browser Notifications from this app.',
askPermissionsResultCanceled:'You canceled the possibility to display Notifications, this status is now remembered in the browser, to re-enable it, click on the small lock icon in front of the url address of this page and select allowed or ask.',
permissionsResultAlreadyGranted:'You have already allowed the default browser Notification for this app.',
},
CSSStyleSheets:[
{href:'/notific.css',integrity:'sha256-DRWmXmh8LQv6A9FM8Zh7IDLDyjI3MvzuVmE6gR6Sn0M='}
],
preloadImages:[],
modulesImportPath:'https://iiic.dev/js/modules',
autoRun:true,
};
rootElement=HTMLElement;
async initImportWithIntegrity(settings=null)
{
console.groupCollapsed('%c NotificPrivate %c initImportWithIntegrity %c('+(settings===null?'without settings':'with settings')+')',
Notific.CONSOLE.CLASS_NAME,
Notific.CONSOLE.METHOD_NAME,
Notific.CONSOLE.INTEREST_PARAMETER
);
console.debug({arguments});
console.groupEnd();
return new Promise((resolve)=>
{
const ip=settings&&settings.modulesImportPath?settings.modulesImportPath:this.settings.modulesImportPath;
import(ip+'/importWithIntegrity.mjs').then((module)=>
{
this.importWithIntegrity=module.importWithIntegrity;
resolve(true);
}).catch(()=>
{
const SKIP_SECURITY_URL='#skip-security-test-only'
if(window.location.hash===SKIP_SECURITY_URL){
console.warn('%c NotificPrivate %c initImportWithIntegrity %c without security!',
Notific.CONSOLE.CLASS_NAME,
Notific.CONSOLE.METHOD_NAME,
Notific.CONSOLE.WARNING
);
this.importWithIntegrity=(path)=>
{
return new Promise((resolve)=>
{
import(path).then((module)=>
{
resolve(module);
});
});
};
resolve(true);
}else{
throw'Security Error : Import with integrity module is missing! You can try to skip this error by adding '+SKIP_SECURITY_URL+' hash into website URL';
}
});
});
}
browserNotification(options)
{
return new Notification(options.title,options);
}
async initImportWithIntegrity(settings)
{
return new Promise((resolve)=>
{
const ip=settings&&settings.modulesImportPath?settings.modulesImportPath:this.settings.modulesImportPath;
import(ip+'/importWithIntegrity.mjs').then((module)=>
{
this.importWithIntegrity=module.importWithIntegrity;
resolve(true);
}).catch(()=>
{
const SKIP_SECURITY_URL='#skip-security-test-only'
if(window.location.hash===SKIP_SECURITY_URL){
this.importWithIntegrity=(path)=>
{
return new Promise((resolve)=>
{
import(path).then((module)=>
{
resolve(module);
});
});
};
resolve(true);
}else{
throw'Security Error : Import with integrity module is missing! You can try to skip this error by adding '+SKIP_SECURITY_URL+' hash into website URL';
}
});
});
}
async pageElementNotification(options)
{
console.groupCollapsed('%c Notific %c pageElementNotification',
Notific.CONSOLE.CLASS_NAME,
Notific.CONSOLE.METHOD_NAME
);
console.debug({options});
const id=this.settings.resultSnippetBehaviour.flashIdPrefix+String(Notific.notificationsLastId++);
const input=await this.elCreator.hiddenInputRadio(id);
const label=await this.elCreator.singleFlashLabel(id);
const alertElement=await this.elCreator.alert(options.body,id);
this.settings.structure.forEach((method)=>
{
if(method in this.elCreator){
this.elCreator[method](alertElement,options,id);
}
});
label.appendChild(alertElement);
console.groupEnd();
return input;
}
elCreator={
br:(parentElement,options)=>
{
return new Promise((resolve)=>
{
if(this.settings.resultSnippetBehaviour.allowLineBreak){
parentElement.appendChild(document.createElement(NotificPrivate.BR_NODE_NAME));
}
resolve(true);
});
},
hiddenInputRadio:(id)=>
{
return new Promise((resolve)=>
{
const input=(document.createElement(NotificPrivate.INPUT_NODE_NAME));
input.type='radio';
input.hidden=true;
input.id=id;
this.importWithIntegrity(
this.settings.modulesImportPath+'/element/bindFunction.mjs',
'sha256-YzQtxTOGPF6uG3Ywyt4D8EDaGoY8QIhxI8G0RxrCMd0='
).then((bindFunction)=>
{
new bindFunction.append(Element);
input.bindFunction('close',function()
{
this.checked=true;
});
this.rootElement.appendChild(input);
resolve(input);
});
});
},
singleFlashLabel:(id)=>
{
return new Promise((resolve)=>
{
const label=(document.createElement(NotificPrivate.LABEL_NODE_NAME));
label.htmlFor=id;
this.rootElement.appendChild(label);
resolve(label);
});
},
alert:(body,id)=>
{
const NAME='alert';
return new Promise((resolve)=>
{
const tag=this.settings.resultSnippetElements[NAME];
if(tag){
const el=(document.createElement(tag));
el.tabIndex=0;
el.setAttribute('role','alert');
el.setAttribute('aria-hidden','false');
el.setAttribute('aria-labelledby',id+this.settings.resultSnippetBehaviour.titleSuffix);
if(body){
el.setAttribute('aria-describedby',id+this.settings.resultSnippetBehaviour.bodySuffix);
}
resolve(el);
}else{
resolve(false);
}
});
},
image:(parentElement,options)=>
{
return new Promise((resolve)=>
{
if(options.image||this.settings.resultSnippetBehaviour.defaultImage.src){
const picture=(document.createElement(NotificPrivate.PICTURE_NODE_NAME));
const img=(document.createElement(NotificPrivate.IMAGE_NODE_NAME));
img.src=options.image?options.image:this.settings.resultSnippetBehaviour.defaultImage.src;
img.alt=this.settings.resultSnippetBehaviour.defaultImage.alt?this.settings.resultSnippetBehaviour.defaultImage.alt:options.title;
img.width=this.settings.resultSnippetBehaviour.defaultImage.width;
img.height=this.settings.resultSnippetBehaviour.defaultImage.height;
img.setAttribute('crossorigin','anonymous');
picture.appendChild(img);
parentElement.appendChild(picture);
}
resolve(true);
});
},
title:(parentElement,options,id)=>
{
const NAME='title';
return new Promise((resolve)=>
{
const tag=this.settings.resultSnippetElements[NAME];
if(tag){
const el=document.createElement(tag);
el.appendChild(document.createTextNode(options.title));
el.id=id+this.settings.resultSnippetBehaviour.titleSuffix;
parentElement.appendChild(el);
}
resolve(true);
});
},
body:(parentElement,options,id)=>
{
const NAME='body';
return new Promise((resolve)=>
{
const tag=this.settings.resultSnippetElements[NAME];
if(tag){
const el=document.createElement(tag);
el.appendChild(document.createTextNode(options.body));
el.id=id+this.settings.resultSnippetBehaviour.bodySuffix;
parentElement.appendChild(el);
}
resolve(true);
});
},
hostname:(parentElement,options)=>
{
const NAME='hostname';
return new Promise((resolve)=>
{
const tag=this.settings.resultSnippetElements[NAME];
if(tag){
const el=document.createElement(tag);
el.appendChild(document.createTextNode(window.location.hostname));
parentElement.appendChild(el);
}
resolve(true);
});
},
}
};
/**
* @public
* @module Notific
* @classdesc Create browser native Notification or as a substitute page element notification (depends of settings)
* @author ic < ic.czech@gmail.com >
* @see https://iiic.dev/notific
* @license https://creativecommons.org/licenses/by-sa/4.0/legalcode.cs CC BY-SA 4.0
* @since Q2 2020
* @version 0.3
*/
export class Notific
{
_private;
static ONLY_PAGE_ELEMENTS=0;
static COMBINE_BY_DOCUMENT_VISIBILITY=1;
static COMBINE_BY_PERMISSIONS=2;
static ONLY_BROWSER_NOTIFICATIONS=3;
static PERMISSIONS_GRANTED='granted';
static CONSOLE={
CLASS_NAME:'color: gray',
METHOD_NAME:'font-weight: normal; color: green',
INTEREST_PARAMETER:'font-weight: normal; font-size: x-small; color: blue',
EVENT_TEXT:'color: orange',
WARNING:'color: red',
};
constructor(
theTitle,
options=null
)
{
console.groupCollapsed('%c Notific',
Notific.CONSOLE.CLASS_NAME
);
console.debug('%c'+'constructor',
Notific.CONSOLE.METHOD_NAME,
[{arguments}]
);
this._private=new NotificPrivate;
const settingsElement=document.getElementById('notific-settings');
const settings=settingsElement?JSON.parse(settingsElement.text):null;
if(options){
const keys=Object.keys(options);
keys.forEach((key)=>
{
this[key]=options[key];
});
}
this.title=theTitle;
this._private.initImportWithIntegrity(settings).then(()=>
{
if(settings){
this.setSettings(settings).then(()=>
{
if(this.settings.autoRun){
this.run();
}
});
}else if(this.settings.autoRun){
this.run();
}
});
console.groupEnd();
}
static notificationsLastId=NotificPrivate.NOTIFIC_ID_STARTS_ON;
actions=[];
badge='';
body='';
data=null;
dir='auto';
icon='';
image='';
lang='';
onclick=null;
onclose=null;
onerror=null;
onshow=null;
renotify=false;
requireInteraction=false;
silent=false;
tag='';
timestamp=Date.now();
title='';
vibrate=[];
set rootElement(htmlElement)
{
this._private.rootElement=htmlElement;
}
get rootElement()
{
return this._private.rootElement;
}
get settings()
{
return this._private.settings;
}
get importWithIntegrity()
{
return this._private.importWithIntegrity;
}
get elCreator()
{
return this._private.elCreator;
}
async setSettings(inObject)
{
console.groupCollapsed('%c Notific %c setSettings',
Notific.CONSOLE.CLASS_NAME,
Notific.CONSOLE.METHOD_NAME
);
console.debug({arguments});
console.groupEnd();
return new Promise((resolve)=>
{
if(inObject.modulesImportPath){
this.settings.modulesImportPath=inObject.modulesImportPath;
}
this.importWithIntegrity(
this.settings.modulesImportPath+'/object/deepAssign.mjs',
'sha256-2eqDRJIU2oMeAVAmOqXp+yoI6EgsIfk9GY2MaH6/kn0='
).then((deepAssign)=>
{
new deepAssign.append(Object);
this._private.settings=Object.deepAssign(this.settings,inObject);
resolve(true);
}).catch(()=>
{
Object.assign(this._private.settings,inObject);
resolve(true);
});
});
}
async propagate()
{
console.debug('%c Notific %c propagate',
Notific.CONSOLE.CLASS_NAME,
Notific.CONSOLE.METHOD_NAME
);
const options={
actions:this.actions,
badge:this.badge,
body:this.body,
data:this.data,
dir:this.dir,
icon:this.icon,
image:this.image,
lang:this.lang,
renotify:this.renotify,
requireInteraction:this.requireInteraction,
silent:this.silent,
tag:this.tag,
title:this.title,
vibrate:this.vibrate,
};
if(this.settings.elementsOrNotificationStrategy===Notific.ONLY_PAGE_ELEMENTS){
return this._private.browserNotification(options);
}else if(this.settings.elementsOrNotificationStrategy===Notific.COMBINE_BY_DOCUMENT_VISIBILITY){
if(document.hidden){
return this._private.browserNotification(options);
}else{
return await this._private.pageElementNotification(options);
}
}else if(this.settings.elementsOrNotificationStrategy===Notific.COMBINE_BY_PERMISSIONS){
if(Notification.permission===Notific.PERMISSIONS_GRANTED){
return this._private.browserNotification(options);
}else{
return await this._private.pageElementNotification(options);
}
}else if(this.settings.elementsOrNotificationStrategy===Notific.ONLY_BROWSER_NOTIFICATIONS){
return await this._private.pageElementNotification(options);
}
}
async initAskForPermissions()
{
return new Promise((resolve)=>
{
if(
this.settings.browserNotificationsPossible!==false
&&this.settings.elementsOrNotificationStrategy>Notific.ONLY_PAGE_ELEMENTS
){
if('Notification'in window){
if(Notification.permission===Notific.PERMISSIONS_GRANTED){
this.settings.browserNotificationsPossible=true;
resolve(true);
}else{
if(this.settings.initAskForPermissions){
const timeout=setTimeout(()=>
{
this.settings.browserNotificationsPossible=false;
resolve(true);
},Number(this.settings.permissionRequestTimeout)*1000);
Notification.requestPermission().then((permission)=>
{
if(permission===Notific.PERMISSIONS_GRANTED){
this.settings.browserNotificationsPossible=true;
clearTimeout(timeout);
resolve(true);
}else{
this.settings.browserNotificationsPossible=false;
clearTimeout(timeout);
resolve(true);
}
});
}else{
this.settings.browserNotificationsPossible=false;
resolve(true);
}
}
}else{
this.settings.browserNotificationsPossible=false;
resolve(true);
}
}
});
}
appendAutoCloseOn(notification)
{
if(this.settings.autoCloseAfter){
setTimeout(function()
{
notification.close();
},this.settings.autoCloseAfter*1000);
}
}
async addCSSStyleSheets()
{
console.debug('%c Notific %c addCSSStyleSheets',
Notific.CONSOLE.CLASS_NAME,
Notific.CONSOLE.METHOD_NAME
);
return new Promise((resolve)=>
{
const usedStyleSheets=new Set();
[...document.styleSheets].forEach((css)=>
{
if(css.disabled===false){
usedStyleSheets.add(css.href);
}
});
this.settings.CSSStyleSheets.forEach((assignment)=>
{
let url=URL;
if(assignment.href.startsWith('https://',0)||assignment.href.startsWith('http://',0)){
url=new URL(assignment.href);
}else{
url=new URL(assignment.href,window.location.protocol+'//'+window.location.hostname);
}
if(!usedStyleSheets.has(url.href)){
fetch(url.href,{
method:'HEAD',
credentials:'omit',
cache:'force-cache',
referrerPolicy:'no-referrer',
redirect:'manual',
mode:'cors'
}).then((response)=>
{
if(response.ok){
return true;
}else{
throw'error';
}
}).then(()=>
{
const link=document.createElement(NotificPrivate.LINK_NODE_NAME);
link.href=url.href;
link.rel='stylesheet';
link.setAttribute('crossorigin','anonymous');
if(assignment.integrity){
link.integrity=assignment.integrity;
}
document.head.appendChild(link);
}).catch(()=>
{
resolve(false);
});
}
});
resolve(true);
});
}
checkRequirements()
{
console.debug('%c Notific %c checkRequirements',
Notific.CONSOLE.CLASS_NAME,
Notific.CONSOLE.METHOD_NAME
);
if(!this.settings.rootElementId){
throw'Root Element\'s id is missing';
}
}
initRootElement()
{
console.debug('%c Notific %c initRootElement',
Notific.CONSOLE.CLASS_NAME,
Notific.CONSOLE.METHOD_NAME
);
this.rootElement=document.getElementById(this.settings.rootElementId);
}
preloadImages()
{
console.groupCollapsed('%c Notific %c preloadImages',
Notific.CONSOLE.CLASS_NAME,
Notific.CONSOLE.METHOD_NAME
);
console.debug(this.settings.preloadImages);
this.settings.preloadImages.forEach((url)=>
{
const href=(url.constructor.name===NotificPrivate.TYPE_STRING)?url:url.href;
const link=document.createElement(NotificPrivate.LINK_NODE_NAME);
link.rel='preload';
link.href=href;
link.as='image';
document.head.appendChild(link);
});
console.groupEnd();
}
showResult()
{
console.debug('%c Notific %c showResult',
Notific.CONSOLE.CLASS_NAME,
Notific.CONSOLE.METHOD_NAME,
);
this.rootElement.hidden=false;
}
askForPermissionsEventListener(event)
{
if(Notification.permission===Notific.PERMISSIONS_GRANTED&&'Notific'in window&&this.settings.texts.permissionsResultAlreadyGranted){
new Notific(this.settings.texts.permissionsResultAlreadyGranted);
}else{
const timeout=setTimeout(()=>
{
this.settings.browserNotificationsPossible=false;
},Number(this.settings.permissionRequestTimeout)*1000);
Notification.requestPermission().then((permission)=>
{
if(permission===Notific.PERMISSIONS_GRANTED){
this.settings.browserNotificationsPossible=true;
clearTimeout(timeout);
if('Notific'in window&&this.settings.texts.askPermissionsResultSuccess){
new Notific(this.settings.texts.askPermissionsResultSuccess);
}
}else{
this.settings.browserNotificationsPossible=false;
clearTimeout(timeout);
if('Notific'in window&&this.settings.texts.askPermissionsResultCanceled){
new Notific(this.settings.texts.askPermissionsResultCanceled);
}
}
});
}
}
async createAskForPermissionsAction()
{
console.debug('%c Notific %c createAskForPermissionsAction',
Notific.CONSOLE.CLASS_NAME,
Notific.CONSOLE.METHOD_NAME,
);
return new Promise((resolve)=>
{
if(this.settings.askForPermissionsId&&'Notification'in window){
const element=document.getElementById(this.settings.askForPermissionsId);
if(element&&Notific.notificationsLastId===NotificPrivate.NOTIFIC_ID_STARTS_ON){
element.addEventListener('click',this.askForPermissionsEventListener.bind(this),{
capture:false,
once:false,
passive:true,
});
}
}
resolve(true);
});
}
run()
{
console.groupCollapsed('%c Notific %c run',
Notific.CONSOLE.CLASS_NAME,
Notific.CONSOLE.METHOD_NAME
);
this.checkRequirements();
this.createAskForPermissionsAction();
this.initAskForPermissions().then(()=>
{
this.addCSSStyleSheets();
this.initRootElement();
this.propagate().then((notification)=>
{
this.appendAutoCloseOn(notification);
});
this.showResult();
});
this.preloadImages();
console.groupEnd();
return this;
}
};
Object.defineProperty(window,'Notific',{
value:Notific,
writable:false,
configurable:true,
enumerable:false,
});
