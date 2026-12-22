import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {randomBytes} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import {createDb} from '../src/db.js';
import {startWorker,original} from '../src/notifications.js';
import {previews} from '../src/mailer.js';

test('isolated HTTP and SQLite recovery', async t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'fp-test-'));
  const database=path.join(root,'test.sqlite');
  const key=randomBytes(32).toString('hex');
  const child=spawn(process.execPath,['--input-type=module','-e',`
    globalThis.fetch=async (url,options)=>{
      if (url!=='https://api.resend.com/emails') throw Error('offline');
      const body=JSON.parse(options.body);
      if(!options.headers.get('Idempotency-Key') || !body.attachments?.length ||
        options.body.length>12000000) throw Error('bad payload');
      return Response.json({id:'mock-id'});
    };
    const {Server}=await import('node:http');
    const listen=Server.prototype.listen;
    Server.prototype.listen=function(){
      return listen.call(this,0,'127.0.0.1',()=>process.send(this.address().port));
    };
    await import('./src/server.js');
  `],{cwd:new URL('../',import.meta.url),stdio:['ignore','ignore','inherit','ipc'],
    env:{DATABASE_PATH:database,UPLOAD_DIR:root,ADMIN_API_KEY:key,NOTIFY_TO:'test@example.invalid',RESEND_API_KEY:'dummy'}});
  t.after(()=>{child.kill();fs.rmSync(root,{force:true,recursive:true});});
  const [port]=await once(child,'message',{signal:AbortSignal.timeout(8000)});
  const api='http://127.0.0.1:'+port+'/api';
  const admin=api+'/admin/enquiries';
  const headers={'x-admin-key':key};
  const db=createDb(database);
  const get=id=>db.prepare('SELECT * FROM notification_jobs WHERE enquiry_id=?').get(id);
  const send=async (bytes,count)=>{
    const form=new FormData();
    for(const field of ['full_name','phone','suburb_postcode','vehicle_type','service_required','parts_to_polish','condition','power_available'])
      form.append(field,'sample');
    form.append('email','person@example.invalid');
    form.append('privacy_consent','Yes');
    for(let i=0;i<count;i++) form.append('job_photos',new Blob([bytes],{type:'image/png'}),'sample.png');
    const res=await fetch(api+'/enquiries',{method:'POST',body:form});
    assert.equal(res.status,201);
    const {enquiry_id:id}=await res.json();
    for(let n=0;n<150 && get(id).state!=='accepted';n++) await new Promise(r=>setTimeout(r,100));
    assert.equal(get(id).provider_id,'mock-id');
    return id;
  };
  let id;
  await t.test('normal upload and provider acceptance',async()=>{
    id=await send(await sharp({create:{width:32,height:32,channels:3,background:'red'}}).png().toBuffer(),1);
  });
  await t.test('nine large originals preserved, email under budget, owner access',async()=>{
    const bytes=await sharp(randomBytes(1500*1200*3),{raw:{width:1500,height:1200,channels:3}}).png().toBuffer();
    assert.ok(bytes.length*9>40000000);
    const large=await send(bytes,9);
    const url=admin+'/'+large;
    const {photos}=await (await fetch(url,{headers})).json();
    assert.equal(photos.length,9);
    for(const target of [admin,url,url+'/photos/'+photos[0].id])
      assert.equal((await fetch(target)).status,401);
    assert.equal((await fetch(admin,{headers:{...headers,origin:'https://example.invalid'}})).status,403);
    for(const photo of photos){
      const response=await fetch(url+'/photos/'+photo.id,{headers});
      assert.match(response.headers.get('cache-control'),/no-store/);
      assert.ok(bytes.equals(Buffer.from(await response.arrayBuffer())));
    }
    const p=db.prepare('SELECT * FROM enquiry_photos WHERE enquiry_id=?').get(large);
    assert.deepEqual(await previews([original(root,p)],10),[]);
    assert.deepEqual(await previews([null,database]),[]);
    assert.equal(original(root,{...p,relative_path:'../test.sqlite'}),null);
  });
  child.kill();
  await once(child,'exit');
  const reset=()=>db.prepare("UPDATE notification_jobs SET state='pending', attempts=0,due=0,mode=0,digest=NULL,started=NULL,provider_id=NULL WHERE enquiry_id=?").run(id);
  const env={NOTIFY_TO:'test@example.invalid',RESEND_API_KEY:'dummy'};
  await t.test('timeout, restart, simultaneous claims and no replay after success',async()=>{
    reset();
    const keys=[];
    const sender=async(_,msg,k)=>{keys.push(k);if(keys.length===1)throw Error('timeout');return {data:{id:'ok'}};};
    await startWorker(db,env,root,sender)();
    assert.equal(get(id).state,'pending');
    db.prepare('UPDATE notification_jobs SET due=0').run();
    const second=createDb(database);
    await Promise.all([db,second].map(d=>startWorker(d,env,root,sender)()));
    await startWorker(db,env,root,sender)();
    assert.equal(get(id).state,'accepted');
    assert.deepEqual(keys,['enquiry/'+id+'/0','enquiry/'+id+'/0']);
    second.close();
  });
  await t.test('explicit size rejection retries details alone',async()=>{
    reset();
    const messages=[];
    await startWorker(db,env,root,async(_,msg,k)=>{
      messages.push([msg,k]);
      return msg.attachments ? {error:{statusCode:422,message:'exceeded size limit'}}:{data:{id:'text'}};
    })();
    assert.equal(get(id).provider_id,'text');
    assert.equal(messages.length,2);
    assert.notEqual(messages[0][1],messages[1][1]);
    assert.match(messages[1][0].text,/person@example.invalid/);
  });
  await t.test('expired uncertain send and pre-migration rows never auto-send',async()=>{
    reset();
    db.prepare('UPDATE notification_jobs SET started=1 WHERE enquiry_id=?').run(id);
    let calls=0;
    const tick=startWorker(db,env,root,async()=>{calls++;});
    await tick();
    assert.equal(get(id).state,'review');
    db.exec('DROP TABLE notification_jobs');
    createDb(database).close();
    await tick();
    assert.equal(get(id).state,'historical_unknown');
    assert.equal(calls,0);
  });
  db.close();
});
