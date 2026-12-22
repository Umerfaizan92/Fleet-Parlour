import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { buildMessage, deliver } from './mailer.js';

export function original(root, photo) {
  try {
    const base = fs.realpathSync(root);
    const file = path.resolve(base, photo.relative_path);
    if (!/^[a-f0-9-]{36}$/i.test(photo.enquiry_id) ||
        path.dirname(file) !== path.join(base, photo.enquiry_id) ||
        path.basename(file) !== photo.stored_name ||
        fs.realpathSync(file) !== file || !fs.statSync(file).isFile()) return null;
    return file;
  } catch { return null; }
}

export function startWorker(db, env, root, send = deliver) {
  let busy = false;
  const claim = db.prepare(`
    UPDATE notification_jobs SET state='sending', attempts=attempts+1,
      started=coalesce(started,@now), due=@now+300000
    WHERE enquiry_id=(SELECT enquiry_id FROM notification_jobs
      WHERE state IN ('pending','sending') AND due<=@now ORDER BY due LIMIT 1)
    RETURNING *`);
  const finish = db.prepare(`UPDATE notification_jobs SET state=?, reason=?, provider_id=?, due=?
    WHERE enquiry_id=? AND state='sending' AND attempts=?`);
  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      const job = claim.get({now: Date.now()});
      if (!job) return;
      const id = job.enquiry_id;
      const done = (state, reason=null, provider=null) => {
        finish.run(state, reason, provider, Date.now()+60000*2**Math.min(job.attempts-1,8), id, job.attempts);
        console.info('[notification]', state, reason || '', id);
      };
      // Do not retry uncertain sends outside Resend's 24-hour deduplication window.
      const expired = () => Date.now()-job.started >= 23*3600000 || Date.now()<job.started;
      if (expired() || job.attempts>8) return done('review','retry_limit');
      if (!env.RESEND_API_KEY || !env.NOTIFY_TO) return done('pending','configuration');
      const enquiry = db.prepare('SELECT * FROM enquiries WHERE id=?').get(id);
      const files = db.prepare('SELECT * FROM enquiry_photos WHERE enquiry_id=? ORDER BY id')
        .all(id).map(p => original(root,p));
      for (let mode=job.mode; mode<=1; mode++) {
        const message = await buildMessage(env,enquiry,files,mode===1);
        const digest = createHash('sha256').update(JSON.stringify(message)).digest('hex');
        if (expired()) return done('review','expired');
        if (job.digest && job.digest!==digest) return done('review','payload_changed');
        const saved = db.prepare(`UPDATE notification_jobs SET digest=? WHERE enquiry_id=?
          AND state='sending' AND attempts=? AND mode=?`).run(digest,id,job.attempts,mode);
        if (!saved.changes) return;
        let result;
        try { result = await send(env,message,'enquiry/'+id+'/'+mode); }
        catch { return done('pending','transport'); }
        if (result.data?.id) return done('accepted',null,result.data.id);
        const e = result.error;
        const status = Number(e?.statusCode);
        // A new key is safe only after explicit size rejection.
        if (!mode && message.attachments?.length && (status===413 ||
          ([400,422].includes(status) && /exceed.*size|too large/i.test(e.message)))) {
          if (!db.prepare(`UPDATE notification_jobs SET mode=1,digest=NULL
            WHERE enquiry_id=? AND state='sending' AND attempts=?`).run(id,job.attempts).changes) return;
          job.digest = null;
          continue;
        }
        return done(job.attempts>=8 ? 'review':'pending',status ? 'provider_'+status:'unknown');
      }
    } catch { console.error('[notification] Worker interrupted. Lease will expire.'); }
    finally { busy=false; }
  };
  return tick;
}
