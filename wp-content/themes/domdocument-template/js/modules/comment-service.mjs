const SERVICE_ATTRIBUTE='data-comment-service';
const DISQUS='disqus';
const REMARK42='remark42';
const DARK_SCHEME_MEDIA='(prefers-color-scheme: dark)';
const PRELOAD_MARGIN='800px 0px';
const appendScript=function(src,isModule=false)
{
const script=document.createElement('script');
if(isModule){
script.type='module';
}
script.src=src;
script.async=true;
(document.head||document.body).append(script);
return script;
};
const starters={
[DISQUS]:function(element)
{
const data=element.dataset;
window.disqus_config=function()
{
this.page.url=data.url;
this.page.identifier=data.identifier;
this.page.title=data.title;
};
appendScript(`https://${data.shortname}.disqus.com/embed.js`).setAttribute('data-timestamp',String(Date.now()));
},
[REMARK42]:function(element)
{
const data=element.dataset;
const config={
host:data.host,
site_id:data.siteId,
url:data.url,
page_title:data.pageTitle,
locale:data.locale||'en',
theme:data.theme||(window.matchMedia(DARK_SCHEME_MEDIA).matches?'dark':'light'),
components:['embed'],
};
if(data.maxShownComments){
config.max_shown_comments=Number(data.maxShownComments);
}
window.remark_config=config;
appendScript(`${data.host}/web/embed.mjs`,true);
},
};
for(const element of document.querySelectorAll(`[${SERVICE_ATTRIBUTE}]`)){
const start=starters[element.getAttribute(SERVICE_ATTRIBUTE)];
if(!start){
continue;
}
if(!('IntersectionObserver'in window)){
start(element);
continue;
}
const observer=new IntersectionObserver(function(entries)
{
if(entries.some((entry)=>entry.isIntersecting)){
observer.disconnect();
start(element);
}
},{rootMargin:PRELOAD_MARGIN});
observer.observe(element);
}
