const imports=new Map();
export function importWithIntegrity(path,integrity)
{
const POSSIBLE_HASHES=['sha256','sha384','sha512'];
const INTEGRITY_DIVIDER='-';
const url=new URL(path,document.baseURI).href;
if(imports.has(url)){
return imports.get(url);
}
if(!integrity){
integrity='is missing!';
}
if(
!POSSIBLE_HASHES.includes(integrity.substring(0,6).toLowerCase())
||integrity.substring(6,7)!==INTEGRITY_DIVIDER
){
integrity=POSSIBLE_HASHES[0]+INTEGRITY_DIVIDER+integrity;
}
imports.set(url,fetch(url,{
integrity:integrity,
}).then((response)=>
{
return response.arrayBuffer();
}).then((source)=>
{
const blobUrl=URL.createObjectURL(new Blob([source],{type:'text/javascript'}));
return import(blobUrl).finally(()=>
{
URL.revokeObjectURL(blobUrl);
});
}).catch((error)=>
{
imports.delete(url);
throw error;
}));
return imports.get(url);
}
