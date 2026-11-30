const rootElement=document.getElementById('varsAdminDdtDashboardWidget');
if(rootElement){
const prepareLangFetches=async function()
{
const promises=[];
[
'https://iiic.dev/api/ddt-dashboard-news-and-security/',
'https://iiic.dev/api/ddt-dashboard-news-and-security/index.php',
'https://iiic.github.io/api/ddt-dashboard-news-and-security/',
'https://into.parts/api/ddt-dashboard-news-and-security/',
].forEach(function(endpoint)
{
promises.push(
fetch(endpoint,{
method:'GET',
credentials:'omit',
cache:'no-cache',
referrerPolicy:'no-referrer',
redirect:'manual',
mode:'cors'
}).then(function(response)
{
if(response.ok){
return response.json();
}
throw new Error(endpoint+': HTTP '+response.status);
})
);
});
return promises;
};
const fetchNews=async function()
{
const promises=await prepareLangFetches();
return Promise.any(promises).then(function(json)
{
return json;
}).catch(function()
{
return null;
});
};
const fetchNiceUrlStatus=async function()
{
const fetchEndpoint=new URL(location);
fetchEndpoint.pathname=fetchEndpoint.pathname.replace('/wp-admin','');
fetchEndpoint.searchParams.set('nice-urls-status','');
return fetch(fetchEndpoint.href,{
method:'GET',
credentials:'omit',
cache:'no-cache',
referrerPolicy:'no-referrer',
redirect:'manual',
mode:'cors'
}).then(function(response)
{
if(response.ok){
return response.text();
}
})
};
const jsonToNode=function(jsonPart)
{
let node;
switch(jsonPart.nodeType){
case Node.ELEMENT_NODE:
node=document.createElement(jsonPart.tagName);
if(jsonPart.attributes){
Object.keys(jsonPart.attributes).forEach(function(key)
{
if(Number.isInteger(Number(key))){
const current=jsonPart.attributes[key];
node.setAttribute(current.name,current.value);
}
});
}
if(jsonPart.childNodes){
Object.keys(jsonPart.childNodes).forEach(function(key)
{
if(Number.isInteger(Number(key))){
const child=jsonToNode(jsonPart.childNodes[key]);
node.appendChild(child);
}
});
}
break;
case Node.TEXT_NODE:
node=document.createTextNode(jsonPart.textContent);
break;
}
return node;
};
const displayNewsDomBy=async function(json)
{
const root=rootElement.querySelector('.inside');
root.querySelector('small').hidden=true;
if(json&&json.status==='ok'){
if(json.html){
root.appendChild(jsonToNode(json.html));
}
}else{
root.appendChild(
document.createTextNode('nepodařilo se navázat spojení k žádnému z informačních bodů, to je zlé :(')
);
}
};
const displayNiceUrlDomBy=async function(text)
{
const root=rootElement.querySelector('.inside');
if(text&&root){
const texts={
'1':'Statické soubory jsou překopírovány do root složky webu a URL adresy tak budou hezčí',
'0':'Nevíme jestli je možné udělat hezčí URL adresy ke statickým souborům',
'-1':'Statické soubory nejsou překopírovány do root složky, URL adresy k souborům budou delší než je nezbytné.',
'-2':'Statické soubory se nepodařilo překopírovat do root složky webu pro hezčí URL adresy. Problém bude nejspíše způsobem nedostatečným oprávněním pro vytvoření adresáře.',
};
const niceUrlsElement=document.createElement('P');
niceUrlsElement.appendChild(document.createTextNode(texts[text]));
root.appendChild(niceUrlsElement);
}
};
fetchNews().then(function(json)
{
displayNewsDomBy(json);
});
fetchNiceUrlStatus().then(function(text)
{
displayNiceUrlDomBy(text);
});
const root=rootElement.querySelector('.inside');
const jsInfoElement=document.createElement('P');
jsInfoElement.appendChild(document.createTextNode('Javascript pro admin inicializován úspěšně'));
root.appendChild(jsInfoElement);
root.appendChild(document.createElement('BR'));
}
