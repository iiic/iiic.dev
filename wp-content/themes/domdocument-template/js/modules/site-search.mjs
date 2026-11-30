const OPERATOR_ATTRIBUTE='data-site-operator';
for(const field of document.querySelectorAll(`input[${OPERATOR_ATTRIBUTE}]`)){
field.form?.addEventListener('formdata',(event)=>{
const query=String(event.formData.get(field.name)??'').trim();
event.formData.set(field.name,`${query} ${field.getAttribute(OPERATOR_ATTRIBUTE)}`.trim());
});
}
