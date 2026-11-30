/**
* @private
* @module ServicWorkerPrivate
* @classdesc @todo … description
* @author ic < ic.czech@gmail.com >
* @see https://iiic.dev/…
* @license https://creativecommons.org/licenses/by-sa/4.0/legalcode.cs CC BY-SA 4.0
* @since Q2 2020
* @version 0.1
* @readonly
*/
const ServicWorkerPrivate=class
{
settings={
hostname:null,
cacheDefaultUrls:['/'],
offlinePage:'/offline.html',
notFoundPage:'/e404.html',
debugIntoConsole:false,
imageExtensions:[
'jpg',
'jpeg',
'png',
'gif',
'bmp',
'tif',
'tiff',
'webp',
],
cspNonce:{
bypass:true,
html:{
identifierStart:' nonce="',
identifierEnd:'"',
},
},
tempMaxItems:20,
cacheInvalidatorLength:7,
serverDrivenTemp:false,
autoCache:false,
autoRun:true,
};
swgs;
tempData=new Object;
getFileExtensionFrom(path)
{
console.groupCollapsed('%c'+this.constructor.name+'%c getFileExtensionFrom %c('+path+')',
ServicWorker.CONSOLE.CLASS_NAME,
ServicWorker.CONSOLE.METHOD_NAME,
ServicWorker.CONSOLE.INTEREST_PARAMETER
);
console.debug({arguments});
console.groupEnd();
const safePath=path.split('?')[0];
return safePath.slice((safePath.lastIndexOf('.')-1>>>0)+2);
}
isImageBy(path)
{
console.groupCollapsed('%c'+this.constructor.name+'%c isImageBy %c('+path+')',
ServicWorker.CONSOLE.CLASS_NAME,
ServicWorker.CONSOLE.METHOD_NAME,
ServicWorker.CONSOLE.INTEREST_PARAMETER
);
console.debug({arguments});
console.groupEnd();
return this.settings.imageExtensions.includes(this.getFileExtensionFrom(path));
}
temp={
put:(path,pair)=>
{
const safePath=this.getSafePathFrom(path,pair.request.destination);
console.groupCollapsed('%c'+this.constructor.name+'%c temp.put %c('+safePath+')',
ServicWorker.CONSOLE.CLASS_NAME,
ServicWorker.CONSOLE.METHOD_NAME,
ServicWorker.CONSOLE.INTEREST_PARAMETER
);
console.debug(path,pair);
console.groupEnd();
if(this.tempData[safePath]){
return true;
}
Object.assign(pair,{timestamp:Date.now()});
if(this.settings.cspNonce.bypass&&pair.response.headers.get(ServicWorker.CSP_HTTP_HEADER)){
const response=pair.response.clone();
response.blob().then((blob)=>
{
blob.text().then((blobText)=>
{
pair.response=new Response(blob,{
status:response.status,
statusText:response.statusText,
headers:this.cloneHeadersFrom(response.headers,blobText)
});
Object.assign(this.tempData,{[safePath]:pair});
});
});
}else{
Object.assign(this.tempData,{[safePath]:pair});
}
while(Object.keys(this.tempData).length>this.settings.tempMaxItems){
const tempKeys=Object.keys(this.tempData);
const oldestItem={key:tempKeys[0],timestamp:this.tempData[tempKeys[0]].timestamp};
tempKeys.forEach((key)=>
{
if(oldestItem.timestamp>this.tempData[key].timestamp){
oldestItem.key=key;
oldestItem.timestamp=this.tempData[key].timestamp;
}
});
delete this.tempData[oldestItem.key];
}
}
};
create404SVGResponse(eventRequest)
{
console.groupCollapsed('%c'+this.constructor.name+'%c create404SVGResponse',
ServicWorker.CONSOLE.CLASS_NAME,
ServicWorker.CONSOLE.METHOD_NAME
);
console.debug({arguments});
console.groupEnd();
const DIVIDER=' ; ';
const dest=eventRequest.destination;
let picText=new String;
if(dest){
picText+=dest+DIVIDER;
}
picText+=eventRequest.url;
const dpr=eventRequest.headers.get('dpr');
if(dpr){
picText+=DIVIDER+'DPR: '+dpr;
}
return new Response('<svg xmlns="http://www.w3.org/2000/svg" width="350" height="250" viewBox="0 0 350 250" preserveAspectRatio="none"><rect width="350" height="250" fill="#eee"/><text text-anchor="middle" x="175" y="125" style="fill:#aaa;font-weight:bold;font-size:12px;font-family:Arial,Helvetica,sans-serif;dominant-baseline:central">'+picText+'</text></svg>',{
status:200,
statusText:'OK',
headers:new Headers({
'Content-Type':'image/svg+xml'
})
});
}
cloneHeadersFrom(nativeHeaders,blobText=null)
{
console.groupCollapsed('%c'+this.constructor.name+'%c cloneHeadersFrom',
ServicWorker.CONSOLE.CLASS_NAME,
ServicWorker.CONSOLE.METHOD_NAME
);
console.debug({arguments});
console.groupEnd();
const CSP_NONCE_PREFIX="'nonce-";
const CSP_NONCE_SUFFIX="'";
const is=this.settings.cspNonce.html.identifierStart;
let nonce='';
const startNoncePosition=blobText.indexOf(is);
if(startNoncePosition>0){
const endNoncePosition=blobText.indexOf(this.settings.cspNonce.html.identifierEnd,startNoncePosition+is.length);
if(endNoncePosition>0){
nonce=blobText.substring(startNoncePosition+is.length,endNoncePosition);
}
}
if(nonce){
const regexp=new RegExp(CSP_NONCE_PREFIX+"(.+?)"+CSP_NONCE_SUFFIX,'i');
const headers=new Headers;
nativeHeaders.forEach((value,key)=>
{
if(key===ServicWorker.CSP_HTTP_HEADER){
headers.append(key,value.replace(regexp,CSP_NONCE_PREFIX+nonce+CSP_NONCE_SUFFIX));
}else{
headers.append(key,value);
}
});
return headers;
}
return nativeHeaders;
}
async manageHtmlDocument(
eventRequest,
response,
clonedResponse
)
{
console.groupCollapsed('%c'+this.constructor.name+'%c manageHtmlDocument',
ServicWorker.CONSOLE.CLASS_NAME,
ServicWorker.CONSOLE.METHOD_NAME
);
console.debug({arguments});
console.groupEnd();
this.temp.put(eventRequest.url,{
request:eventRequest,
response:clonedResponse
});
return new Promise((resolve)=>
{
if(this.settings.cspNonce.bypass&&response.headers.get(ServicWorker.CSP_HTTP_HEADER)){
return response.blob().then((blob)=>
{
return blob.text().then((blobText)=>
{
resolve(new Response(blob,{
status:response.status,
statusText:response.statusText,
headers:this.cloneHeadersFrom(response.headers,blobText)
}));
});
});
}else{
return response;
}
});
}
manageNonHtmlRequest(
eventRequest,
nativeEventRequest,
response,
clonedResponse
)
{
console.groupCollapsed('%c'+this.constructor.name+'%c manageNonHtmlRequest',
ServicWorker.CONSOLE.CLASS_NAME,
ServicWorker.CONSOLE.METHOD_NAME
);
console.debug({arguments});
console.groupEnd();
if(
response.type===ServicWorker.BASIC_RESPONSE_TYPE
&&response.status===404
&&nativeEventRequest.mode!==ServicWorker.NAVIGATE_REQUEST_MODE
&&(nativeEventRequest.destination===ServicWorker.IMAGE_REQUEST_DESTINATION
||this.isImageBy(eventRequest.url)
)
){
return this.create404SVGResponse(nativeEventRequest);
}
if(eventRequest.cache!==ServicWorker.REQUEST_NO_CACHE&&this.settings.autoCache){
caches.open(this.settings.hostname).then((cache)=>
{
cache.put(this.getSafePathFrom(eventRequest.url,eventRequest.destination),clonedResponse);
});
}
}
async isCachedBy(path,withErrorHttpStatus=false,isHtmlDocument=false)
{
const safePath=this.getSafePathFrom(path,isHtmlDocument?ServicWorker.DOCUMENT_REQUEST_DESTINATION:'');
console.groupCollapsed('%c'+this.constructor.name+'%c isCachedBy %c('+safePath+')',
ServicWorker.CONSOLE.CLASS_NAME,
ServicWorker.CONSOLE.METHOD_NAME,
ServicWorker.CONSOLE.INTEREST_PARAMETER
);
console.debug({arguments});
console.groupEnd();
const caches=(this.swgs.caches);
return caches.open(this.settings.hostname).then((cache)=>
{
return cache.match(safePath).then((response)=>
{
return typeof response!=='undefined'&&response.ok===!withErrorHttpStatus;
});
});
}
async getOfflineResponseBy(error)
{
console.groupCollapsed('%c'+this.constructor.name+'%c getOfflineResponseBy',
ServicWorker.CONSOLE.CLASS_NAME,
ServicWorker.CONSOLE.METHOD_NAME
);
console.debug({arguments});
console.groupEnd();
const serviceUnavailable=()=>
{
return new Response('<h1>Service Unavailable</h1>',{
status:503,
statusText:'Service Unavailable',
headers:new Headers({
'Content-Type':'text/html'
})
});
}
return new Promise((resolve)=>
{
if(navigator.onLine){
this.isCachedBy(this.settings.notFoundPage,true).then((status)=>
{
console.log('výsledek',status);
if(status){
resolve(caches.match(this.settings.notFoundPage));
}else{
resolve(serviceUnavailable());
}
});
}else{
this.isCachedBy(this.settings.offlinePage).then((status)=>
{
if(status){
resolve(caches.match(this.settings.offlinePage));
}else{
resolve(serviceUnavailable());
}
});
}
});
}
getSafePathFrom(path,eventRequestDestination)
{
console.groupCollapsed('%c'+this.constructor.name+'%c getSafePathFrom %c('+path+')',
ServicWorker.CONSOLE.CLASS_NAME,
ServicWorker.CONSOLE.METHOD_NAME,
ServicWorker.CONSOLE.INTEREST_PARAMETER
);
console.debug({arguments});
console.groupEnd();
const POSSIBLE_PROTOCOLS=['https://','http://'];
const SLASH='/';
const QUESTION_MARK='?';
let safePath=path;
let crossDomain=false;
if(path.substring(0,this.settings.hostname.length)===this.settings.hostname){
POSSIBLE_PROTOCOLS.forEach((possibleProtocol)=>
{
if(safePath.substr(0,possibleProtocol.length)===possibleProtocol){
safePath=safePath.replace(possibleProtocol,'');
if(safePath.indexOf(SLASH)!==-1){
safePath=safePath.substring(safePath.indexOf(SLASH))
crossDomain=true;
}
}
});
if(safePath.substr(0,SLASH.length)!==SLASH){
safePath=SLASH+safePath;
}
}
let cacheInvalidatorString=false;
if(safePath.includes(QUESTION_MARK)){
const qsaString=safePath.substring(safePath.indexOf(QUESTION_MARK));
if(qsaString.length===this.settings.cacheInvalidatorLength){
cacheInvalidatorString=true;
}
}
if(
eventRequestDestination!==ServicWorker.DOCUMENT_REQUEST_DESTINATION
&&cacheInvalidatorString
&&!crossDomain
){
safePath=safePath.slice(0,-this.settings.cacheInvalidatorLength);
}
return safePath;
}
async manageFetchBy(trusted,eventRequest,nativeEventRequest)
{
console.groupCollapsed('%c'+this.constructor.name+'%c manageFetchBy',
ServicWorker.CONSOLE.CLASS_NAME,
ServicWorker.CONSOLE.METHOD_NAME
);
console.debug({arguments});
console.groupEnd();
return fetch(eventRequest).then((response)=>
{
if(eventRequest.method==='GET'&&response&&this.settings.autoCache){
const clonedResponse=response.clone();
if(this.isHtmlDocument(trusted,eventRequest,response)){
return this.manageHtmlDocument(eventRequest,response,clonedResponse);
}else{
const image404response=this.manageNonHtmlRequest(eventRequest,nativeEventRequest,response,clonedResponse);
if(image404response){
return image404response;
}
}
}
return response;
}).catch((error)=>
{
return this.getOfflineResponseBy(error);
});
}
isHtmlDocument(trusted,eventRequest,response)
{
console.groupCollapsed('%c'+this.constructor.name+'%c isHtmlDocument %c('+eventRequest.url+')',
ServicWorker.CONSOLE.CLASS_NAME,
ServicWorker.CONSOLE.METHOD_NAME,
ServicWorker.CONSOLE.INTEREST_PARAMETER
);
console.debug({arguments});
console.groupEnd();
if(
trusted
&&response.type===ServicWorker.BASIC_RESPONSE_TYPE
&&response.status>=200
&&response.status<400
&&eventRequest.mode===ServicWorker.NAVIGATE_REQUEST_MODE
&&eventRequest.destination===ServicWorker.DOCUMENT_REQUEST_DESTINATION
){
return true;
}
return false;
}
async checkNewestVersionOf(trusted,eventRequest,nativeEventRequest,nativeResponse)
{
console.groupCollapsed('%c'+this.constructor.name+'%c checkNewestVersionOf',
ServicWorker.CONSOLE.CLASS_NAME,
ServicWorker.CONSOLE.METHOD_NAME
);
console.debug({arguments});
console.groupEnd();
const LAST_MODIFIED_HEADER_NAME='Last-Modified';
return new Promise((resolve)=>
{
if(this.isHtmlDocument(trusted,eventRequest,nativeResponse)){
const nativeLastModif=Date.parse(nativeResponse.headers.get(LAST_MODIFIED_HEADER_NAME));
if(nativeLastModif){
fetch(nativeResponse.url).then((response)=>
{
const lastModif=Date.parse(response.headers.get(LAST_MODIFIED_HEADER_NAME));
if(lastModif&&lastModif>nativeLastModif){
const caches=(this.swgs.caches);
caches.open(this.settings.hostname).then((cache)=>
{
cache.put(this.getSafePathFrom(eventRequest.url,eventRequest.destination),response);
console.log('narazil jsem na novější verzi dokumentu… vkládám do cache');
resolve(true);
});
}else{
resolve(null);
}
});
}
}
});
}
async cacheResource(path,action,isHtmlDocument=false)
{
console.groupCollapsed('%c'+this.constructor.name+'%c cacheResource',
ServicWorker.CONSOLE.CLASS_NAME,
ServicWorker.CONSOLE.METHOD_NAME
);
console.debug({arguments});
console.groupEnd();
const caches=(this.swgs.caches);
const safePath=this.getSafePathFrom(path);
return caches.open(this.settings.hostname).then((cache)=>
{
if(action===ServicWorker.ADD_INTO_CACHE){
const resourceInTemp=this.tempData[safePath];
if(resourceInTemp){
return cache.put(this.getSafePathFrom(resourceInTemp.request.url,resourceInTemp.request.destination),resourceInTemp.response.clone()).then(()=>
{
return true;
});
}else{
return cache.add(safePath).then(()=>
{
return true;
});
}
}else if(action===ServicWorker.REMOVE_FROM_CACHE){
return cache.delete(safePath).then((status)=>
{
return status;
});
}
});
}
}
/**
* @public
* @module ServicWorker
* @classdesc @todo … description
* @author ic < ic.czech@gmail.com >
* @see https://iiic.dev/…
* @license https://creativecommons.org/licenses/by-sa/4.0/legalcode.cs CC BY-SA 4.0
* @since Q2 2020
* @version 0.1
*/
const ServicWorker=class
{
_private;
static IS_CACHED_BY=1;
static ADD_INTO_CACHE=2;
static REMOVE_FROM_CACHE=3;
static CONNECTION_LOST=4;
static CONNECTION_REPAIRED=5;
static NOTIFIC_FROM_WORKER=6;
static REQUEST_NO_CACHE='no-cache';
static BASIC_RESPONSE_TYPE='basic';
static IMAGE_REQUEST_DESTINATION='image';
static NAVIGATE_REQUEST_MODE='navigate';
static DOCUMENT_REQUEST_DESTINATION='document';
static CSP_HTTP_HEADER='content-security-policy';
static CONSOLE={
CLASS_NAME:'color: gray',
METHOD_NAME:'font-weight: normal; color: green',
INTEREST_PARAMETER:'font-weight: normal; font-size: x-small; color: blue',
EVENT_TEXT:'color: orange',
WARNING:'color: red',
};
constructor(
swgs,
hostname,
settings=null
)
{
this._private=new ServicWorkerPrivate;
this.swgs=swgs;
if(settings){
Object.assign(this._private.settings,settings);
}
if(!this.settings.debugIntoConsole){
const methods=[
'debug',
'groupCollapsed',
'groupEnd',
'log',
];
methods.forEach(function(methodName)
{
console[methodName]=function(){};
});
}
console.groupCollapsed('%c'+this.constructor.name+'%c constructor',
ServicWorker.CONSOLE.CLASS_NAME,
ServicWorker.CONSOLE.METHOD_NAME
);
console.debug({arguments});
this.setHostname(hostname);
if(this.settings.autoRun){
this.run();
}
console.groupEnd();
}
get settings()
{
return this._private.settings;
}
set settings(inObject)
{
Object.assign(this._private.settings,inObject);
}
set swgs(swgs)
{
this._private.swgs=swgs;
}
get swgs()
{
return this._private.swgs;
}
get tempData()
{
return this._private.tempData;
}
initActivateEventListener()
{
console.debug('%c'+this.constructor.name+'%c initActivateEventListener',
ServicWorker.CONSOLE.CLASS_NAME,
ServicWorker.CONSOLE.METHOD_NAME
);
this.swgs.addEventListener('activate',(event)=>
{
const swgs=(event.target);
const clients=swgs.clients;
const registration=swgs.registration;
});
}
setHostname(hostname)
{
console.groupCollapsed('%c'+this.constructor.name+'%c setHostname %c('+hostname+')',
ServicWorker.CONSOLE.CLASS_NAME,
ServicWorker.CONSOLE.METHOD_NAME,
ServicWorker.CONSOLE.INTEREST_PARAMETER
);
console.debug({arguments});
const SLASH='/';
if(hostname.slice(-SLASH.length)===SLASH){
this.settings.hostname=hostname.substring(0,hostname.length-SLASH.length);
}else{
this.settings.hostname=hostname;
}
console.debug(this.settings.hostname);
console.groupEnd();
}
initErrorEventListener()
{
console.debug('%c'+this.constructor.name+'%c initErrorEventListener',
ServicWorker.CONSOLE.CLASS_NAME,
ServicWorker.CONSOLE.METHOD_NAME
);
this.swgs.addEventListener('error',(event)=>
{
console.log('sw: error event',event);
});
}
async initFetchEventListener()
{
console.debug('%c'+this.constructor.name+'%c initFetchEventListener',
ServicWorker.CONSOLE.CLASS_NAME,
ServicWorker.CONSOLE.METHOD_NAME
);
this.swgs.addEventListener('fetch',(event)=>
{
const swgs=(event.target);
const caches=(swgs.caches);
let eventRequest=event.request;
let nativeEventRequest=null;
nativeEventRequest=eventRequest;
event.respondWith(
caches.match(
this._private.getSafePathFrom(eventRequest.url,eventRequest.destination)
).then((response)=>
{
if(response){
this._private.checkNewestVersionOf(event.isTrusted,eventRequest,nativeEventRequest,response);
return response;
}
return this._private.manageFetchBy(event.isTrusted,eventRequest,nativeEventRequest);
})
);
});
}
async initInstallEventListener()
{
console.debug('%c'+this.constructor.name+'%c initInstallEventListener',
ServicWorker.CONSOLE.CLASS_NAME,
ServicWorker.CONSOLE.METHOD_NAME
);
return new Promise((resolve)=>
{
this.swgs.addEventListener('install',(event)=>
{
const swgs=(event.target);
if(this.settings.autoCache){
const caches=(swgs.caches);
event.waitUntil(
caches.open(this.settings.hostname).then((cache)=>
{
return cache.addAll(this.settings.cacheDefaultUrls).then(()=>
{
swgs.skipWaiting();
resolve(true);
});
})
);
}else{
swgs.skipWaiting();
}
});
});
}
initLoadEventListener()
{
console.debug('%c'+this.constructor.name+'%c initLoadEventListener',
ServicWorker.CONSOLE.CLASS_NAME,
ServicWorker.CONSOLE.METHOD_NAME
);
this.swgs.addEventListener('load',(event)=>
{
console.log('sw: load event',event);
});
}
async messageToFrontend(message,event,matchByWcUrl)
{
console.debug('%c'+this.constructor.name+'%c messageToFrontend'+' %c('+event.data.action+')',
ServicWorker.CONSOLE.CLASS_NAME,
ServicWorker.CONSOLE.METHOD_NAME,
ServicWorker.CONSOLE.INTEREST_PARAMETER
);
const swgs=(event.target);
const clients=swgs.clients;
if(event.data.action){
message.actionResponse=event.data.action;
}
if(event.data.url){
message.url=event.data.url;
}
if(event.data.parentId){
message.parentId=event.data.parentId;
}
clients.matchAll({
includeUncontrolled:true
}).then((windowClients)=>
{
windowClients.forEach((wc)=>
{
if(matchByWcUrl){
if(wc.url===matchByWcUrl){
wc.postMessage(message);
}
}else{
wc.postMessage(message);
}
});
});
}
initMessageEventListener()
{
console.debug('%c'+this.constructor.name+'%c initMessageEventListener',
ServicWorker.CONSOLE.CLASS_NAME,
ServicWorker.CONSOLE.METHOD_NAME
);
this.swgs.addEventListener('message',(event)=>
{
console.groupCollapsed('%c'+this.constructor.name+'%c message'+'%c event %c('+event.data.action+')',
ServicWorker.CONSOLE.CLASS_NAME,
ServicWorker.CONSOLE.METHOD_NAME,
ServicWorker.CONSOLE.EVENT_TEXT,
ServicWorker.CONSOLE.INTEREST_PARAMETER
);
console.debug({arguments});
if(event.isTrusted&&event.data){
const swgs=(event.target);
const clients=swgs.clients;
console.debug(event.data);
if(event.data.action===ServicWorker.IS_CACHED_BY){
this._private.isCachedBy(event.data.url,false,event.data.isHtmlDocument).then((isResourceCached)=>
{
this.messageToFrontend({
response:isResourceCached,
},event,event.data.url);
});
}else if(event.data.action===ServicWorker.ADD_INTO_CACHE||event.data.action===ServicWorker.REMOVE_FROM_CACHE){
this._private.cacheResource(event.data.url,event.data.action,event.data.isHtmlDocument).then((result)=>
{
this.messageToFrontend({
response:result,
},event,event.data.url);
});
}else if(event.data.action===ServicWorker.CONNECTION_LOST){
this.messageToFrontend({response:true},event);
}else if(event.data.action===ServicWorker.CONNECTION_REPAIRED){
this.messageToFrontend({response:true},event);
}
}
console.groupEnd();
});
}
initPushEventListener()
{
console.debug('%c'+this.constructor.name+'%c initPushEventListener',
ServicWorker.CONSOLE.CLASS_NAME,
ServicWorker.CONSOLE.METHOD_NAME
);
this.swgs.addEventListener('push',(event)=>
{
console.groupCollapsed('%c'+this.constructor.name+'%c push'+'%c event',
ServicWorker.CONSOLE.CLASS_NAME,
ServicWorker.CONSOLE.METHOD_NAME,
ServicWorker.CONSOLE.EVENT_TEXT
);
console.debug({arguments});
const NOTIFICATION_GRANTED='granted';
const swgs=(event.target);
const pmd=event.data;
const message=pmd.text();
console.debug(message);
console.groupEnd();
const registration=swgs.registration;
const clients=swgs.clients;
clients.matchAll({
includeUncontrolled:true
}).then((windowClients)=>
{
if(windowClients.length>=1){
let i=0;
windowClients.forEach((wc)=>
{
i++;
if(wc.focused||i===windowClients.length){
wc.postMessage({message:message,actionResponse:ServicWorker.NOTIFIC_FROM_WORKER});
}
});
}else if(Notification.permission===NOTIFICATION_GRANTED){
registration.showNotification(message);
}
});
});
}
initSyncEventListener()
{
console.debug('%c'+this.constructor.name+'%c initSyncEventListener',
ServicWorker.CONSOLE.CLASS_NAME,
ServicWorker.CONSOLE.METHOD_NAME
);
this.swgs.addEventListener('sync',(event)=>
{
const tagText=event.tag;
});
}
initCloseEventListener()
{
console.debug('%c'+this.constructor.name+'%c initCloseEventListener',
ServicWorker.CONSOLE.CLASS_NAME,
ServicWorker.CONSOLE.METHOD_NAME
);
this.swgs.addEventListener('close',(event)=>
{
console.log('sw: close event',event);
});
}
initNotificationclickEventListener()
{
console.debug('%c'+this.constructor.name+'%c initNotificationclickEventListener',
ServicWorker.CONSOLE.CLASS_NAME,
ServicWorker.CONSOLE.METHOD_NAME
);
this.swgs.addEventListener('notificationclick',(event)=>
{
console.log('sw: notificationclick event',event);
});
}
initNotificationcloseEventListener()
{
console.debug('%c'+this.constructor.name+'%c initNotificationcloseEventListener',
ServicWorker.CONSOLE.CLASS_NAME,
ServicWorker.CONSOLE.METHOD_NAME
);
this.swgs.addEventListener('notificationclose',(event)=>
{
console.log('sw: notificationclose event',event);
});
}
initPushsubscriptionchangeEventListener()
{
console.debug('%c'+this.constructor.name+'%c initPushsubscriptionchangeEventListener',
ServicWorker.CONSOLE.CLASS_NAME,
ServicWorker.CONSOLE.METHOD_NAME
);
this.swgs.addEventListener('pushsubscriptionchange',(event)=>
{
console.log('sw: pushsubscriptionchange event',event);
});
}
checkDefaultCacheUrls()
{
console.debug('%c'+this.constructor.name+'%c checkDefaultCacheUrls',
ServicWorker.CONSOLE.CLASS_NAME,
ServicWorker.CONSOLE.METHOD_NAME
);
}
checkInitData()
{
console.debug('%c'+this.constructor.name+'%c checkInitData',
ServicWorker.CONSOLE.CLASS_NAME,
ServicWorker.CONSOLE.METHOD_NAME
);
if(!this.swgs){
throw'Critical error : ServiceWorkerGlobalScope in unreachable';
}
if(!this.settings.hostname){
throw'Critical error : Hostname is not set';
}
}
async storeOfflinePage()
{
console.debug('%c'+this.constructor.name+'%c storeOfflinePage',
ServicWorker.CONSOLE.CLASS_NAME,
ServicWorker.CONSOLE.METHOD_NAME
);
return new Promise((resolve)=>
{
if(this.settings.autoCache){
this._private.isCachedBy(this.settings.offlinePage).then((status)=>
{
if(!status){
const caches=(this.swgs.caches);
caches.open(this.settings.hostname).then((cache)=>
{
cache.add(this.settings.offlinePage);
resolve(true);
});
}
}).catch(()=>
{
resolve(false);
});
}else{
resolve(true);
}
});
}
async storeNotFoundPage()
{
console.debug('%c'+this.constructor.name+'%c storeNotFoundPage',
ServicWorker.CONSOLE.CLASS_NAME,
ServicWorker.CONSOLE.METHOD_NAME
);
return new Promise((resolve)=>
{
if(this.settings.autoCache){
this._private.isCachedBy(this.settings.notFoundPage).then((status)=>
{
if(!status){
const caches=(this.swgs.caches);
caches.open(this.settings.hostname).then((cache)=>
{
const request=new Request(this.settings.notFoundPage);
return fetch(request).then((response)=>
{
caches.open(this.settings.hostname).then((cache)=>
{
cache.put(this._private.getSafePathFrom(request.url,request.destination),response);
resolve(true);
});
});
});
}
}).catch(()=>
{
resolve(false);
});
}else{
resolve(true);
}
});
}
run()
{
console.groupCollapsed('%c'+this.constructor.name+'%c run',
ServicWorker.CONSOLE.CLASS_NAME,
ServicWorker.CONSOLE.METHOD_NAME
);
this.checkInitData();
this.checkDefaultCacheUrls();
this.initInstallEventListener().then(()=>
{
this.storeOfflinePage();
this.storeNotFoundPage();
});
this.initActivateEventListener();
this.initErrorEventListener();
this.initFetchEventListener();
this.initLoadEventListener();
this.initMessageEventListener();
this.initPushEventListener();
this.initSyncEventListener();
this.initCloseEventListener();
this.initNotificationclickEventListener();
this.initNotificationcloseEventListener();
this.initPushsubscriptionchangeEventListener();
console.groupEnd();
return true;
}
}
