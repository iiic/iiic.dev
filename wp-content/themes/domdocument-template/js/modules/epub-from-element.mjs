/**
* @private
* @module EPubFromElementPrivate
* @classdesc Creates ePub export for e-readers from selected html element(s) - private part
* @author ic < ic.czech@gmail.com >
* @see https://iiic.dev/epub-from-element
* @license https://creativecommons.org/licenses/by-sa/4.0/legalcode.cs CC BY-SA 4.0
* @since Q3 2021
* @version 0.5
* @readonly
*
* [2026-11-22] v0.3: ePub se umí vytvořit přímo v prohlížeči (createEPubInBrowser()). Dříve ho vždy skládal server
* (PHP + TPEpubCreator + rozšíření zip) a obrázky si stahoval přes HTTP, takže jediný proces php-cgi čekal na síť
* (případně sám na sebe). Teď se obsah převede na platné XHTML (XMLSerializer), obrázky se vezmou z prohlížeče (většinou
* z cache) a vše se zabalí do ZIPu (EPUB 3 + toc.ncx pro starší čtečky). Funguje i na statickém webu bez PHP.
*
* [2026-12-22] v0.4:
* - Okno s hotovým ePubem je z knihovny Dialogic (pravidlo 19 v README.md šablony domdocument-template, sekce „Okno ePubu
*   v knihovně Dialogic“). Dříve vlastní <dialog> ze stránky (resultsElementId) se styly css/epub-from-element.css, které
*   pravidly dialog {} měnily i ostatní okna na stránce. Bez Dialogicu (neprošel kontrolou SRI) se ePub stáhne rovnou.
* - Hotový ePub si modul pamatuje: další kliknutí na tlačítko okno jen znovu otevře (obrázky se znovu nestahují).
* - Odstraněna tvorba ePubu na serveru (ePubServerSideEndpoints, serverSideHeaders, prepareFetches()) a sdílení odkazu na
*   soubor na serveru (ePubTempPathPrefix, tlačítko share) – server ePub od v0.3 netvoří a žádný soubor na něm není.
*/
const DIALOGIC_MODULES=['./dialogic/0.2.1/modules/string/hashCode.mjs','./dialogic/0.2.1/dialogic.mjs'];
const LOADED_ATTRIBUTE='data-module-loaded';
const FAILED_ATTRIBUTE='data-module-failed';
const importVerified=(path)=>new Promise((resolve,reject)=>
{
const url=new URL(path,import.meta.url).href;
const element=[...document.querySelectorAll('script[type="module"][integrity]')].find((script)=>script.src===url);
const settle=()=>
{
if(element.hasAttribute(FAILED_ATTRIBUTE)){
reject(new Error('Modul neprošel kontrolou integrity (SRI) nebo se nenačetl: '+url));
}else if(element.hasAttribute(LOADED_ATTRIBUTE)){
resolve(import(url));
}else{
return false;
}
return true;
};
if(!element){
reject(new Error('Ve stránce chybí <script type="module" integrity> pro '+url));
}else if(!settle()){
element.addEventListener('load',settle,{once:true});
element.addEventListener('error',settle,{once:true});
}
});
const EPubFromElementPrivate=class
{
static ANCHOR_NODE_NAME='A';
static B_NODE_NAME='B';
static BUTTON_NODE_NAME='BUTTON';
static P_NODE_NAME='P';
static H1_NODE_NAME='H1';
static MINUS='-';
static DOT='.';
static CLICK_EVENT_NAME='click';
static KEYDOWN_EVENT_NAME='keydown';
static ESCAPE_KEY='Escape';
static EPUB_MIME_TYPE='application/epub+zip';
static XHTML_NAMESPACE='http://www.w3.org/1999/xhtml';
static SVG_NAMESPACE='http://www.w3.org/2000/svg';
static XML_NAMESPACE='http://www.w3.org/XML/1998/namespace';
static XML_PROLOG='<?xml version="1.0" encoding="UTF-8"?>\n';
static PAGE_FILE_NAME='page1.xhtml';
static STYLE_FILE_NAME='style.css';
static ALWAYS_REMOVED=[
'script','noscript','style','link','meta','template','iframe','object','embed','video','audio','canvas',
'form','button','input','select','textarea','dialog','[hidden]',
];
static CORE_IMAGE_TYPES={
'image/jpeg':'jpg',
'image/png':'png',
'image/gif':'gif',
'image/svg+xml':'svg',
};
static IMAGE_ATTRIBUTES_TO_REMOVE=['srcset','sizes','loading','decoding','fetchpriority'];
static XML_ATTRIBUTE_NAME=/^[A-Za-z_][\w.\-]*(:[A-Za-z_][\w.\-]*)?$/;
static CRC32_TABLE=(()=>
{
const table=new Uint32Array(256);
for(let n=0;n<256;n++){
let c=n;
for(let k=0;k<8;k++){
c=c&1?0xEDB88320^(c>>>1):c>>>1;
}
table[n]=c>>>0;
}
return table;
})();
static CONSOLE={
CLASS_NAME:'color: gray',
METHOD_NAME:'font-weight: normal; color: green',
INTEREST_PARAMETER:'font-weight: normal; font-size: x-small; color: blue',
EVENT_TEXT:'color: orange',
WARNING:'color: red',
};
settings={
exportElementQuerySelectors:['[itemtype="https://schema.org/Article"]'],
toggleEPubElementId:'epub',
togglePrintElementId:'print',
ePubStyleSheet:{href:'',integrity:''},
removeFromExportQuerySelectors:[],
ePub:{
fileName:'',
title:'',
author:'',
language:'',
license:'',
publisher:'',
},
dialogicSettingsId:'dialogic-settings',
classes:{
buttons:'',
},
texts:{
title:'Your article in ePub format is ready',
fileName:'File name',
fileSize:'File size',
download:'Download ePub',
downloadTitle:'Download ePub file into this device',
close:'Close',
closeTitle:'Close popup',
textValueDelimiter:': ',
},
modulesImportPath:'https://iiic.dev/js/modules',
autoRun:true,
};
ePubFile=null;
ePubUrl='';
Dialogic=null;
dialog=null;
importWithIntegrity;
async initImportWithIntegrity(settings=null)
{
console.groupCollapsed('%c EPubFromElementPrivate %c initImportWithIntegrity %c('+(settings===null?'without settings':'with settings')+')',
EPubFromElement.CONSOLE.CLASS_NAME,
EPubFromElement.CONSOLE.METHOD_NAME,
EPubFromElement.CONSOLE.INTEREST_PARAMETER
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
console.warn('%c EPubFromElementPrivate %c initImportWithIntegrity %c without security!',
EPubFromElement.CONSOLE.CLASS_NAME,
EPubFromElement.CONSOLE.METHOD_NAME,
EPubFromElement.CONSOLE.WARNING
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
async initBytesToSize()
{
console.log('%c EPubFromElementPrivate %c initBytesToSize',
EPubFromElement.CONSOLE.CLASS_NAME,
EPubFromElement.CONSOLE.METHOD_NAME
);
return this.importWithIntegrity(
this.settings.modulesImportPath+'/number/bytesToSize.mjs',
'sha256-KHsAMJ4R3Gv6UQjSseH5VlBy+ka0vQhXBAK7dhahr1U='
).then((bytesToSize)=>
{
new bytesToSize.append(Number);
return true;
});
}
async setSettings(inObject)
{
console.groupCollapsed('%c EPubFromElement %c setSettings',
EPubFromElement.CONSOLE.CLASS_NAME,
EPubFromElement.CONSOLE.METHOD_NAME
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
this.settings=Object.deepAssign(this.settings,inObject);
resolve(true);
}).catch(()=>
{
Object.assign(this.settings,inObject);
resolve(true);
});
});
}
static crc32(bytes)
{
let crc=0xFFFFFFFF;
for(let i=0;i<bytes.length;i++){
crc=EPubFromElementPrivate.CRC32_TABLE[(crc^bytes[i])&0xFF]^(crc>>>8);
}
return(crc^0xFFFFFFFF)>>>0;
}
static async deflateRaw(bytes)
{
if(typeof CompressionStream==='undefined'){
return null;
}
try{
const stream=new Blob([bytes]).stream().pipeThrough(new CompressionStream('deflate-raw'));
return new Uint8Array(await new Response(stream).arrayBuffer());
}catch(error){
return null;
}
}
static async createZip(files,mimeType)
{
const encoder=new TextEncoder();
const now=new Date();
const dosTime=(now.getHours()<<11)|(now.getMinutes()<<5)|(now.getSeconds()>>1);
const dosDate=((now.getFullYear()-1980)<<9)|((now.getMonth()+1)<<5)|now.getDate();
const localParts=[];
const centralParts=[];
let offset=0;
let centralSize=0;
for(const file of files){
const name=encoder.encode(file.name);
const flags=/^[\x20-\x7E]*$/.test(file.name)?0:0x0800;
const crc=EPubFromElementPrivate.crc32(file.data);
let data=file.data;
let method=0;
if(file.compress){
const deflated=await EPubFromElementPrivate.deflateRaw(file.data);
if(deflated&&deflated.length<file.data.length){
data=deflated;
method=8;
}
}
const local=new DataView(new ArrayBuffer(30));
local.setUint32(0,0x04034B50,true);
local.setUint16(4,20,true);
local.setUint16(6,flags,true);
local.setUint16(8,method,true);
local.setUint16(10,dosTime,true);
local.setUint16(12,dosDate,true);
local.setUint32(14,crc,true);
local.setUint32(18,data.length,true);
local.setUint32(22,file.data.length,true);
local.setUint16(26,name.length,true);
local.setUint16(28,0,true);
localParts.push(local,name,data);
const central=new DataView(new ArrayBuffer(46));
central.setUint32(0,0x02014B50,true);
central.setUint16(4,20,true);
central.setUint16(6,20,true);
central.setUint16(8,flags,true);
central.setUint16(10,method,true);
central.setUint16(12,dosTime,true);
central.setUint16(14,dosDate,true);
central.setUint32(16,crc,true);
central.setUint32(20,data.length,true);
central.setUint32(24,file.data.length,true);
central.setUint16(28,name.length,true);
central.setUint32(42,offset,true);
centralParts.push(central,name);
offset+=30+name.length+data.length;
centralSize+=46+name.length;
}
const end=new DataView(new ArrayBuffer(22));
end.setUint32(0,0x06054B50,true);
end.setUint16(8,files.length,true);
end.setUint16(10,files.length,true);
end.setUint32(12,centralSize,true);
end.setUint32(16,offset,true);
return new Blob([...localParts,...centralParts,end],{type:mimeType});
}
static escapeXml(text)
{
return String(text).replace(/[<>&"']/g,(character)=>
{
return{'<':'&lt;','>':'&gt;','&':'&amp;','"':'&quot;','\'':'&apos;'}[character];
});
}
static createUuid()
{
const bytes=crypto.getRandomValues(new Uint8Array(16));
bytes[6]=(bytes[6]&0x0F)|0x40;
bytes[8]=(bytes[8]&0x3F)|0x80;
const hex=[...bytes].map((byte)=>byte.toString(16).padStart(2,'0')).join('');
return hex.slice(0,8)+'-'+hex.slice(8,12)+'-'+hex.slice(12,16)+'-'+hex.slice(16,20)+'-'+hex.slice(20);
}
static async toCoreImage(blob)
{
const type=blob.type.split(';')[0].trim().toLowerCase();
if(type in EPubFromElementPrivate.CORE_IMAGE_TYPES){
return type===blob.type?blob:new Blob([blob],{type:type});
}
if(typeof createImageBitmap==='undefined'||typeof OffscreenCanvas==='undefined'){
return null;
}
const bitmap=await createImageBitmap(blob);
const canvas=new OffscreenCanvas(bitmap.width,bitmap.height);
const context=canvas.getContext('2d');
context.drawImage(bitmap,0,0);
bitmap.close();
const pixels=context.getImageData(0,0,canvas.width,canvas.height).data;
let opaque=true;
for(let i=3;i<pixels.length;i+=4){
if(pixels[i]<255){
opaque=false;
break;
}
}
return canvas.convertToBlob(opaque?{type:'image/jpeg',quality:0.9}:{type:'image/png'});
}
static async addImage(url,images)
{
try{
const response=await fetch(url,{
credentials:'same-origin',
cache:'force-cache',
referrerPolicy:'no-referrer',
});
if(!response.ok){
return null;
}
const image=await EPubFromElementPrivate.toCoreImage(await response.blob());
if(!image){
return null;
}
const path='images/img'+(images.length+1)+'.'+EPubFromElementPrivate.CORE_IMAGE_TYPES[image.type];
images.push({
path:path,
type:image.type,
data:new Uint8Array(await image.arrayBuffer()),
});
return path;
}catch(error){
console.warn('%c EPubFromElementPrivate %c addImage %c'+url,
EPubFromElement.CONSOLE.CLASS_NAME,
EPubFromElement.CONSOLE.METHOD_NAME,
EPubFromElement.CONSOLE.WARNING,
error
);
return null;
}
}
prepareExportClone(element)
{
const clone=element.cloneNode(true);
const liveImages=element.querySelectorAll('img');
clone.querySelectorAll('img').forEach((image,index)=>
{
const live=liveImages[index];
image.setAttribute('src',live&&live.currentSrc?live.currentSrc:image.src);
EPubFromElementPrivate.IMAGE_ATTRIBUTES_TO_REMOVE.forEach((name)=>
{
image.removeAttribute(name);
});
});
clone.querySelectorAll('picture').forEach((picture)=>
{
picture.querySelectorAll('source').forEach((source)=>
{
source.remove();
});
picture.replaceWith(...picture.childNodes);
});
clone.querySelectorAll([...EPubFromElementPrivate.ALWAYS_REMOVED,...this.settings.removeFromExportQuerySelectors].join(',')).forEach((removed)=>
{
removed.remove();
});
const page=new URL(window.location.href);
page.hash='';
clone.querySelectorAll('a[href]').forEach((anchor)=>
{
try{
const target=new URL(anchor.getAttribute('href'),document.baseURI);
const hash=target.hash;
target.hash='';
anchor.setAttribute('href',hash&&target.href===page.href?hash:target.href+hash);
}catch(error){
anchor.removeAttribute('href');
}
});
[clone,...clone.querySelectorAll('*')].forEach((node)=>
{
[...node.attributes].forEach((attribute)=>
{
if(
/^on/i.test(attribute.name)
||!EPubFromElementPrivate.XML_ATTRIBUTE_NAME.test(attribute.name)
||(attribute.name==='style'&&/url\s*\(/i.test(attribute.value))
){
node.removeAttribute(attribute.name);
}
});
});
return clone;
}
async fetchEPubStyleSheet()
{
const styleSheet=this.settings.ePubStyleSheet;
if(!styleSheet||!styleSheet.href){
return'';
}
try{
const response=await fetch(new URL(styleSheet.href,document.baseURI).href,{
credentials:'same-origin',
cache:'force-cache',
integrity:styleSheet.integrity||'',
});
return response.ok?await response.text():'';
}catch(error){
return'';
}
}
async createEPubInBrowser()
{
console.groupCollapsed('%c EPubFromElementPrivate %c createEPubInBrowser',
EPubFromElement.CONSOLE.CLASS_NAME,
EPubFromElement.CONSOLE.METHOD_NAME
);
console.groupEnd();
const ePub=this.settings.ePub;
const language=ePub.language||'und';
const title=ePub.title||document.title||window.location.href;
const identifier='urn:uuid:'+EPubFromElementPrivate.createUuid();
const x=EPubFromElementPrivate.escapeXml;
const xhtml=document.implementation.createDocument(EPubFromElementPrivate.XHTML_NAMESPACE,'html',null);
const body=xhtml.createElementNS(EPubFromElementPrivate.XHTML_NAMESPACE,'body');
const images=[];
const imagePaths=new Map();
for(const selector of this.settings.exportElementQuerySelectors){
const element=document.querySelector(selector);
if(!element){
continue;
}
const clone=this.prepareExportClone(element);
for(const image of[...clone.querySelectorAll('img')]){
const url=image.getAttribute('src')||'';
if(!imagePaths.has(url)){
imagePaths.set(url,url?await EPubFromElementPrivate.addImage(url,images):null);
}
const path=imagePaths.get(url);
if(path){
image.setAttribute('src',path);
}else if(image.alt){
image.replaceWith(document.createTextNode(image.alt));
}else{
image.remove();
}
}
[...clone.childNodes].forEach((node)=>
{
body.appendChild(xhtml.importNode(node,true));
});
}
if(!body.hasChildNodes()){
throw new Error('Nothing to export into ePub (exportElementQuerySelectors match no element)');
}
const html=xhtml.documentElement;
const head=xhtml.createElementNS(EPubFromElementPrivate.XHTML_NAMESPACE,'head');
const titleElement=xhtml.createElementNS(EPubFromElementPrivate.XHTML_NAMESPACE,'title');
const link=xhtml.createElementNS(EPubFromElementPrivate.XHTML_NAMESPACE,'link');
html.setAttribute('lang',language);
html.setAttributeNS(EPubFromElementPrivate.XML_NAMESPACE,'xml:lang',language);
titleElement.appendChild(xhtml.createTextNode(title));
link.setAttribute('rel','stylesheet');
link.setAttribute('type','text/css');
link.setAttribute('href',EPubFromElementPrivate.STYLE_FILE_NAME);
head.append(titleElement,link);
html.append(head,body);
const page=EPubFromElementPrivate.XML_PROLOG+'<!DOCTYPE html>\n'+new XMLSerializer().serializeToString(xhtml);
const hasSvg=body.getElementsByTagNameNS(EPubFromElementPrivate.SVG_NAMESPACE,'svg').length>0;
const modified=new Date().toISOString().replace(/\.\d+Z$/,'Z');
const container=EPubFromElementPrivate.XML_PROLOG
+'<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">\n'
+'<rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles>\n'
+'</container>\n';
const opf=EPubFromElementPrivate.XML_PROLOG
+'<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="BookID" xml:lang="'+x(language)+'">\n'
+'<metadata xmlns:dc="http://purl.org/dc/elements/1.1/">\n'
+'<dc:identifier id="BookID">'+identifier+'</dc:identifier>\n'
+'<dc:title>'+x(title)+'</dc:title>\n'
+'<dc:language>'+x(language)+'</dc:language>\n'
+(ePub.author?'<dc:creator>'+x(ePub.author)+'</dc:creator>\n':'')
+(ePub.publisher?'<dc:publisher>'+x(ePub.publisher)+'</dc:publisher>\n':'')
+(ePub.license?'<dc:rights>'+x(ePub.license)+'</dc:rights>\n':'')
+'<dc:source>'+x(window.location.href)+'</dc:source>\n'
+'<meta property="dcterms:modified">'+modified+'</meta>\n'
+'</metadata>\n'
+'<manifest>\n'
+'<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>\n'
+'<item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>\n'
+'<item id="style" href="'+EPubFromElementPrivate.STYLE_FILE_NAME+'" media-type="text/css"/>\n'
+'<item id="page1" href="'+EPubFromElementPrivate.PAGE_FILE_NAME+'" media-type="application/xhtml+xml"'+(hasSvg?' properties="svg"':'')+'/>\n'
+images.map((image,index)=>
{
return'<item id="img'+(index+1)+'" href="'+image.path+'" media-type="'+image.type+'"/>\n';
}).join('')
+'</manifest>\n'
+'<spine toc="ncx"><itemref idref="page1"/></spine>\n'
+'</package>\n';
const nav=EPubFromElementPrivate.XML_PROLOG+'<!DOCTYPE html>\n'
+'<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" lang="'+x(language)+'" xml:lang="'+x(language)+'">\n'
+'<head><title>'+x(title)+'</title></head>\n'
+'<body><nav epub:type="toc" id="toc"><ol><li><a href="'+EPubFromElementPrivate.PAGE_FILE_NAME+'">'+x(title)+'</a></li></ol></nav></body>\n'
+'</html>\n';
const ncx=EPubFromElementPrivate.XML_PROLOG
+'<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">\n'
+'<head><meta name="dtb:uid" content="'+identifier+'"/><meta name="dtb:depth" content="1"/><meta name="dtb:totalPageCount" content="0"/><meta name="dtb:maxPageNumber" content="0"/></head>\n'
+'<docTitle><text>'+x(title)+'</text></docTitle>\n'
+'<navMap><navPoint id="navpoint-1" playOrder="1"><navLabel><text>'+x(title)+'</text></navLabel><content src="'+EPubFromElementPrivate.PAGE_FILE_NAME+'"/></navPoint></navMap>\n'
+'</ncx>\n';
const encoder=new TextEncoder();
return EPubFromElementPrivate.createZip([
{name:'mimetype',data:encoder.encode(EPubFromElementPrivate.EPUB_MIME_TYPE),compress:false},
{name:'META-INF/container.xml',data:encoder.encode(container),compress:true},
{name:'OEBPS/content.opf',data:encoder.encode(opf),compress:true},
{name:'OEBPS/nav.xhtml',data:encoder.encode(nav),compress:true},
{name:'OEBPS/toc.ncx',data:encoder.encode(ncx),compress:true},
{name:'OEBPS/'+EPubFromElementPrivate.STYLE_FILE_NAME,data:encoder.encode(await this.fetchEPubStyleSheet()),compress:true},
{name:'OEBPS/'+EPubFromElementPrivate.PAGE_FILE_NAME,data:encoder.encode(page),compress:true},
...images.map((image)=>
{
return{name:'OEBPS/'+image.path,data:image.data,compress:image.type==='image/svg+xml'};
}),
],EPubFromElementPrivate.EPUB_MIME_TYPE);
}
async getDialogic()
{
if(!this.Dialogic){
try{
this.Dialogic=(await Promise.all(DIALOGIC_MODULES.map(importVerified)))[1].Dialogic;
}catch(error){
console.error('%c EPubFromElementPrivate %c getDialogic %cokno Dialogic není k dispozici, ePub se stáhne bez okna',
EPubFromElement.CONSOLE.CLASS_NAME,
EPubFromElement.CONSOLE.METHOD_NAME,
EPubFromElement.CONSOLE.WARNING,
error
);
return null;
}
}
return this.Dialogic;
}
createDownloadLink()
{
if(!this.ePubUrl){
this.ePubUrl=URL.createObjectURL(this.ePubFile);
}
const link=document.createElement(EPubFromElementPrivate.ANCHOR_NODE_NAME);
const content=document.createElement(EPubFromElementPrivate.B_NODE_NAME);
link.href=this.ePubUrl;
link.rel='alternate';
link.type=this.ePubFile.type;
link.download=this.settings.ePub.fileName;
link.title=this.settings.texts.downloadTitle;
if(this.settings.ePub.language){
link.hreflang=this.settings.ePub.language;
}
content.appendChild(document.createTextNode(this.settings.texts.download));
link.appendChild(content);
return link;
}
downloadWithoutDialog()
{
const link=this.createDownloadLink();
link.hidden=true;
document.body.appendChild(link);
link.click();
link.remove();
}
closeDialog()
{
const dialog=this.dialog;
if(!dialog){
return;
}
if(dialog.open){
dialog.close();
}else if(dialog.isConnected){
this.Dialogic.removeDialogFromList(dialog);
dialog.remove();
}
this.dialog=null;
}
async showResult(opener)
{
console.debug('%c EPubFromElementPrivate %c showResult',
EPubFromElement.CONSOLE.CLASS_NAME,
EPubFromElement.CONSOLE.METHOD_NAME
);
const Dialogic=await this.getDialogic();
if(!Dialogic){
this.downloadWithoutDialog();
return;
}
this.closeDialog();
const texts=this.settings.texts;
const{scrollX,scrollY}=window;
const dialog=new Dialogic(texts.title,{requireInteraction:true,vibrate:0},this.settings.dialogicSettingsId);
window.scrollTo({left:scrollX,top:scrollY,behavior:'instant'});
this.dialog=dialog;
const fileName=document.createElement(EPubFromElementPrivate.P_NODE_NAME);
const fileSize=document.createElement(EPubFromElementPrivate.P_NODE_NAME);
const buttons=document.createElement(EPubFromElementPrivate.P_NODE_NAME);
const download=this.createDownloadLink();
const close=document.createElement(EPubFromElementPrivate.BUTTON_NODE_NAME);
fileName.appendChild(document.createTextNode(texts.fileName+texts.textValueDelimiter+this.settings.ePub.fileName));
this.initBytesToSize().then(()=>
{
fileSize.appendChild(document.createTextNode(texts.fileSize+texts.textValueDelimiter+Number(this.ePubFile.size).bytesToSize()));
}).catch(()=>
{
fileSize.appendChild(document.createTextNode(texts.fileSize+texts.textValueDelimiter+this.ePubFile.size+' B'));
});
if(this.settings.classes.buttons){
buttons.className=this.settings.classes.buttons;
}
close.type='button';
close.title=texts.closeTitle;
close.appendChild(document.createTextNode(texts.close));
close.addEventListener(EPubFromElementPrivate.CLICK_EVENT_NAME,()=>
{
this.closeDialog();
},{
capture:false,
once:false,
passive:true,
});
buttons.append(download,' ',close);
const description=document.getElementById(dialog.getAttribute('aria-describedby')??'');
(description??dialog).append(fileName,fileSize,buttons);
dialog.addEventListener(EPubFromElementPrivate.KEYDOWN_EVENT_NAME,(event)=>
{
if(event.key===EPubFromElementPrivate.ESCAPE_KEY&&this.dialog===dialog){
this.closeDialog();
}
});
let closed=false;
dialog.addEventListener('close',()=>
{
if(!closed){
closed=true;
if(this.dialog===dialog){
this.dialog=null;
}
if(opener.isConnected){
opener.focus({preventScroll:true});
}
}
});
download.focus({preventScroll:true});
}
};
/**
* @public
* @module EPubFromElement
* @classdesc Creates ePub export for e-readers from selected html element(s)
* @author ic < ic.czech@gmail.com >
* @see https://iiic.dev/epub-from-element
* @license https://creativecommons.org/licenses/by-sa/4.0/legalcode.cs CC BY-SA 4.0
* @since Q3 2021
* @version 0.5
*/
export class EPubFromElement extends EPubFromElementPrivate
{
#private;
constructor(settingsElement=null)
{
console.groupCollapsed('%c EPubFromElement',
EPubFromElement.CONSOLE.CLASS_NAME
);
console.debug('%c'+'constructor',
EPubFromElement.CONSOLE.METHOD_NAME,
[{arguments}]
);
const parent=super();
this.#private=parent;
const settings=settingsElement?JSON.parse(settingsElement.text):null;
parent.initImportWithIntegrity(settings).then(()=>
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
async getEPub()
{
if(!this.ePubFile){
this.ePubFile=await this.createEPubInBrowser();
}
return this.ePubFile;
}
checkRequirements()
{
console.debug('%c EPubFromElement %c checkRequirements',
EPubFromElement.CONSOLE.CLASS_NAME,
EPubFromElement.CONSOLE.METHOD_NAME
);
if(!this.settings.exportElementQuerySelectors||!this.settings.exportElementQuerySelectors.length){
throw new Error('Element(s) for export into epub is missing');
}
}
setEPubMetadata()
{
console.debug('%c EPubFromElement %c setEPubMetadata',
EPubFromElement.CONSOLE.CLASS_NAME,
EPubFromElement.CONSOLE.METHOD_NAME,
);
Object.keys(this.settings.ePub).forEach((key)=>
{
if(!this.settings.ePub[key]){
let result='';
switch(key){
case'fileName':
result=window.location.href.replace(window.location.origin,'');
result=result.replaceAll('/','-')
.replaceAll(EPubFromElement.DOT,'-')
.replaceAll('?','-')
.replaceAll('&','-')
.replaceAll('#','-');
if(result[0]===EPubFromElement.MINUS){
result=window.location.hostname+result;
}
result+='.epub';
break;
case'title':
result=document.title;
if(!result){
const title=document.querySelector(EPubFromElement.H1_NODE_NAME);
if(title){
result=title.textContent;
}
}
break;
case'author':
const author=document.querySelector('article [itemprop="author"]');
if(author){
result=author.textContent;
}
break;
case'language':
result=document.lastElementChild.lang;
break;
case'license':
const licence=document.querySelector('article .license');
if(licence){
result=licence.textContent;
}
break;
case'publisher':
const publisher=document.querySelector('header .banner a[rel~="home"]');
if(publisher){
result=publisher.textContent.trim()||publisher.querySelector('img')?.alt||'';
}
break;
}
this.settings.ePub[key]=result;
}
});
}
initPrint()
{
console.debug('%c EPubFromElement %c initPrint',
EPubFromElement.CONSOLE.CLASS_NAME,
EPubFromElement.CONSOLE.METHOD_NAME,
);
if(this.settings.togglePrintElementId){
const printAction=document.getElementById(this.settings.togglePrintElementId);
if(printAction){
printAction.addEventListener(EPubFromElement.CLICK_EVENT_NAME,function()
{
window.print();
},{
capture:false,
once:false,
passive:true,
});
printAction.disabled=false;
printAction.hidden=false;
}
}
}
initGetEPub()
{
console.debug('%c EPubFromElement %c initGetEPub',
EPubFromElement.CONSOLE.CLASS_NAME,
EPubFromElement.CONSOLE.METHOD_NAME,
);
if(this.settings.toggleEPubElementId){
const getEPubAction=document.getElementById(this.settings.toggleEPubElementId);
if(getEPubAction){
getEPubAction.addEventListener(EPubFromElement.CLICK_EVENT_NAME,()=>
{
getEPubAction.disabled=true;
this.getEPub().then(()=>
{
return this.showResult(getEPubAction);
}).catch((error)=>
{
console.error('%c EPubFromElement %c getEPub',
EPubFromElement.CONSOLE.CLASS_NAME,
EPubFromElement.CONSOLE.METHOD_NAME,
error
);
}).finally(()=>
{
getEPubAction.disabled=false;
});
},{
capture:false,
once:false,
passive:true,
});
getEPubAction.disabled=false;
getEPubAction.hidden=false;
}
}
}
run()
{
console.groupCollapsed('%c EPubFromElement %c run',
EPubFromElement.CONSOLE.CLASS_NAME,
EPubFromElement.CONSOLE.METHOD_NAME
);
this.checkRequirements();
this.setEPubMetadata();
this.initPrint();
this.initGetEPub();
console.groupEnd();
return this;
}
};
new EPubFromElement(document.getElementById('epub-from-element-settings'));
