const TEXT_SELECTOR='[data-text-fingerprint]';
const SKIPPED_SELECTOR='script, style, template, noscript, iframe, [data-text-fingerprint-skip]';
const WHITESPACE=/[\t\n\f\r ]+/g;
const CHECK_ATTRIBUTE='data-text-fingerprint-check';
const MATCH_ATTRIBUTE='data-text-match';
const MISMATCH_ATTRIBUTE='data-text-mismatch';
const FAILED_ATTRIBUTE='data-text-failed';
export const fingerprintText=(element)=>
{
const clone=element.cloneNode(true);
clone.querySelectorAll(SKIPPED_SELECTOR).forEach((skipped)=>skipped.remove());
return clone.textContent.replace(WHITESPACE,' ').replace(/^ | $/g,'');
};
export const sha256Hex=async(text)=>
{
const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(text));
return[...new Uint8Array(digest)].map((byte)=>byte.toString(16).padStart(2,'0')).join('');
};
export const fingerprintOfHtml=async(html)=>
{
const element=new DOMParser().parseFromString(html,'text/html').querySelector(TEXT_SELECTOR);
if(!element){
throw new Error('Stránka nemá prvek '+TEXT_SELECTOR);
}
return sha256Hex(fingerprintText(element));
};
const setUp=(block)=>
{
const button=block.querySelector('button');
const output=block.querySelector('output');
if(!button||!output||!globalThis.crypto?.subtle){
return;
}
button.hidden=false;
button.addEventListener('click',async()=>
{
button.disabled=true;
output.replaceChildren();
try{
const response=await fetch(location.href,{cache:'no-store'});
if(!response.ok){
throw new Error('HTTP '+response.status);
}
const fingerprint=await fingerprintOfHtml(await response.text());
if(fingerprint===block.getAttribute(CHECK_ATTRIBUTE)){
output.textContent=block.getAttribute(MATCH_ATTRIBUTE)??'';
}else{
const[before,after='']=(block.getAttribute(MISMATCH_ATTRIBUTE)??'%s').split('%s',2);
const code=document.createElement('code');
code.textContent=fingerprint;
output.append(before,code,after);
}
}catch(error){
console.warn(error);
output.textContent=block.getAttribute(FAILED_ATTRIBUTE)??'';
}finally{
button.disabled=false;
}
});
};
document.querySelectorAll('['+CHECK_ATTRIBUTE+']').forEach(setUp);
