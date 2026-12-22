'use strict';
const form = document.querySelector('form');
const lock = document.querySelector('#lock');
const panel = document.querySelector('section');
const statusLine = document.querySelector('[role=status]');
let key, timer, offset=0;
function clearSession(){
  key='';
  panel.replaceChildren();
  form.reset();
  form.hidden=false;
  lock.hidden=true;
  statusLine.textContent='';
  clearTimeout(timer);
}
lock.onclick=clearSession;
window.addEventListener('pagehide',clearSession);
async function run(task){
  statusLine.textContent='Loading…';
  const session=key;
  try {
    await task();
    if(key===session) statusLine.textContent='';
  } catch {
    if(key===session) statusLine.textContent='Unable to load. Check your owner key or try again later.';
  }
}
function button(label,task){
  const el=document.createElement('button');
  el.textContent=label;
  el.onclick=()=>run(task);
  panel.append(el);
}
async function read(suffix,binary=false){
  const session=key;
  const response=await fetch('/api/admin/enquiries'+suffix,{
    headers:{'x-admin-key':session},cache:'no-store',redirect:'error'
  });
  if(!response.ok) throw Error();
  const value=await (binary ? response.blob() : response.json());
  if(!key || key!==session) throw Error();
  clearTimeout(timer);
  timer=setTimeout(clearSession,300000);
  return value;
}
async function detail(id){
  const route='/'+encodeURIComponent(id);
  const {enquiry,notification,photos}=await read(route);
  panel.replaceChildren();
  button('Back to enquiries',list);
  const text=document.createElement('pre');
  text.textContent=Object.entries({...enquiry,notification:notification?.state})
    .map(([name,value])=>name.replaceAll('_',' ')+': '+(value??'—')).join('\n');
  panel.append(text);
  for(const p of photos) button('Download original · '+p.original_name,async()=>{
    const file=await read(route+'/photos/'+p.id,true);
    const a=document.createElement('a');
    a.href=URL.createObjectURL(file);
    a.download='photo-'+p.id+'.'+({'image/jpeg':'jpg','image/png':'png','image/webp':'webp','image/heic':'heic','image/heif':'heif'}[p.mime_type]||'bin');
    a.click();
    setTimeout(()=>URL.revokeObjectURL(a.href),30000);
  });
}
async function list(){
  const {enquiries}=await read('?offset='+offset);
  form.hidden=true;
  lock.hidden=false;
  panel.replaceChildren();
  if(offset) button('Newer',()=>{offset-=200;return list();});
  if(!enquiries.length) panel.append('No enquiries on this page.');
  for(const e of enquiries) button([e.reference_code,e.full_name,e.created_at.slice(0,10),e.notification_status].join(' · '),()=>detail(e.id));
  if(enquiries.length===200) button('Older',()=>{offset+=200;return list();});
}
form.onsubmit=event=>{
  event.preventDefault();
  key=form.querySelector('input').value;
  form.reset();
  offset=0;
  run(list);
};
