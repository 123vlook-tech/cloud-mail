// Persistent, opt-in-only campaign ledger. Never retry an ambiguous SMTP submission.
// D1 UPDATE ... RETURNING is the atomic reservation; every reservation counts toward limits.
import BizError from '../error/biz-error.js';
import verify from '../utils/verify-utils.js';
const HOUR = 3600_000, DAY = 24 * HOUR, FRESH = 10 * 60_000;
export const LIMITS = Object.freeze({qq: 1000, other: 500, hour: 2500, provider: 3000, reserve: 500, gap: DAY});
const schema = [
  `CREATE TABLE IF NOT EXISTS mq_control (id INTEGER PRIMARY KEY CHECK(id=1), last_stop INTEGER NOT NULL DEFAULT 0, health_at INTEGER NOT NULL DEFAULT 0, provider_used INTEGER NOT NULL DEFAULT 3000, feedback_ok INTEGER NOT NULL DEFAULT 0, reason TEXT NOT NULL DEFAULT 'not configured')`,
  `INSERT OR IGNORE INTO mq_control(id) VALUES(1)`,
  `CREATE TABLE IF NOT EXISTS mq_campaign (id TEXT PRIMARY KEY, fingerprint TEXT UNIQUE NOT NULL, audience_fingerprint TEXT NOT NULL, subject TEXT NOT NULL, body TEXT NOT NULL, format TEXT NOT NULL, name TEXT NOT NULL, address TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'draft', created INTEGER NOT NULL, round_started INTEGER, round_limit INTEGER NOT NULL DEFAULT 20, round_used INTEGER NOT NULL DEFAULT 0, last_reason TEXT)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS mq_one_running ON mq_campaign(state) WHERE state='running'`,
  `CREATE TABLE IF NOT EXISTS mq_target (id TEXT PRIMARY KEY, campaign TEXT NOT NULL, email TEXT NOT NULL, mailbox TEXT NOT NULL, sender TEXT NOT NULL, domain TEXT NOT NULL, category TEXT NOT NULL CHECK(category IN ('qq','other')), provider TEXT NOT NULL DEFAULT 'legacy', state TEXT NOT NULL DEFAULT 'pending', attempt_at INTEGER, message_id TEXT UNIQUE NOT NULL, token TEXT UNIQUE NOT NULL, accepted_at INTEGER, delivered_at INTEGER,  UNIQUE(campaign,mailbox))`,
  `CREATE INDEX IF NOT EXISTS mq_pending ON mq_target(campaign,state,id)`,
  `CREATE INDEX IF NOT EXISTS mq_attempts ON mq_target(attempt_at,domain,category)`,
  `CREATE TABLE IF NOT EXISTS mq_suppression (mailbox TEXT PRIMARY KEY, reason TEXT NOT NULL, created INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS mq_feedback (event_id TEXT PRIMARY KEY, event TEXT NOT NULL, created INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS mq_schema (id TEXT PRIMARY KEY)`
];
const fail = (message, code=400) => {throw new BizError(message, code);};
const p=(db,sql,...args)=>db.prepare(sql).bind(...args);
// Map known public domains to mailbox providers. Unknown/custom domains share
// one conservative bucket; do not interpret arbitrary domain names as distinct providers.
export const PROVIDERS=Object.freeze({
  qq:['qq.com','foxmail.com','vip.qq.com','exmail.qq.com'],
  gmail:['gmail.com','googlemail.com'],
  microsoft:['outlook.com','hotmail.com','live.com','msn.com','live.cn','hotmail.co.uk','outlook.com.cn'],
  netease:['163.com','126.com','yeah.net','vip.163.com','vip.126.com'],
  apple:['icloud.com','me.com','mac.com'],
  proton:['proton.me','protonmail.com','protonmail.ch','pm.me'],
  yahoo_aol:['yahoo.com','ymail.com','rocketmail.com','aol.com','yahoo.co.uk','yahoo.com.cn','yahoo.com.tw','yahoo.com.hk'],
  sina:['sina.com','sina.cn','vip.sina.com'], sohu:['sohu.com','vip.sohu.com'],
  aliyun:['aliyun.com'], mobile:['139.com'], telecom:['189.cn'], unicom:['wo.cn'],
  zoho:['zoho.com','zoho.eu','zohomail.com'], gmx:['gmx.com','gmx.de','gmx.net','mail.com','web.de'],
  yandex:['yandex.com','yandex.ru','ya.ru'], mailru:['mail.ru','bk.ru','inbox.ru','list.ru']
});
export function providerOf(email){
  const domain=domainOf(String(email).toLowerCase());
  return Object.entries(PROVIDERS).find(([,domains])=>domains.includes(domain))?.[0]||'unknown';
}
export async function ensureQueue(db){
  await db.batch(schema.map(sql=>db.prepare(sql)));
  if(await p(db,"SELECT id FROM mq_schema WHERE id='providers-v1'").first())return;
  const columns=(await db.prepare('PRAGMA table_info(mq_target)').all()).results;
  if(!columns.some(c=>c.name==='provider')){
    try{await db.prepare("ALTER TABLE mq_target ADD COLUMN provider TEXT NOT NULL DEFAULT 'legacy'").run();}
    catch(e){if(!(await db.prepare('PRAGMA table_info(mq_target)').all()).results.some(c=>c.name==='provider'))throw e;}
  }
  const domain="LOWER(SUBSTR(email,INSTR(email,'@')+1))";
  const groups=Object.entries(PROVIDERS).map(([name,domains])=>"WHEN "+domain+" IN ("+domains.map(x=>"'"+x+"'").join(',')+") THEN '"+name+"'").join(' ');
  await db.batch([
    db.prepare("UPDATE mq_target SET provider=CASE "+groups+" ELSE 'unknown' END WHERE provider='legacy'"),
    db.prepare('CREATE INDEX IF NOT EXISTS mq_provider_attempts ON mq_target(domain,provider,attempt_at)'),
    db.prepare("INSERT OR IGNORE INTO mq_schema(id) VALUES('providers-v1')")
  ]);
}
export function mailbox(email) {
  if(typeof email!=='string') fail('无效邮箱');
  const value=email.trim().toLowerCase();
  if(value.length>254 || !verify.isEmail(value)) fail('无效邮箱');
  let [name,domain]=value.split('@');
  if(domain==='gmail.com'||domain==='googlemail.com'){ name=name.split('+')[0].replaceAll('.',''); domain='gmail.com'; if(!name) fail('无效邮箱');}
  return name+'@'+domain;
}
export function category(email){return providerOf(email)==='qq'?'qq':'other';}
const domainOf = email => email.split('@')[1];
const uid=()=>crypto.randomUUID();
async function digest(s){return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(s))),x=>x.toString(16).padStart(2,'0')).join('');}
export async function createDraft(db,data,approvedSenders,now=Date.now()){
  if(data.consent!==true) fail('必须确认营销许可');
  if(!Array.isArray(data.recipients)||!data.recipients.length||data.recipients.length>30000) fail('名单数量无效');
  if(!Array.isArray(data.excluded)||data.excluded.length>30000) fail('排除名单无效');
  if(!Array.isArray(data.senders)||!data.senders.length||data.senders.length>4) fail('请选择已验证发件邮箱');
  const senders=[...new Set(data.senders.map(v=>{mailbox(v);return v.trim().toLowerCase();}))];
  if(new Set(senders.map(domainOf)).size!==senders.length||senders.some(v=>!approvedSenders.includes(v))) fail('发件邮箱未验证');
  const subject=String(data.subject||''),body=String(data.body||''),format=data.format||'text',name=String(data.name||''),address=String(data.address||'');
  if(!subject.trim()||subject.length>200||/[\x00-\x1f\x7f]/.test(subject+name)||name.length>100||!body.trim()||body.length>49000||!['text','html'].includes(format)||address.length>500) fail('邮件内容无效');
  const block=new Set(data.excluded.map(mailbox));
  const unique=new Map();
  for(const value of data.recipients) {const key=mailbox(value);if(!block.has(key)&&!unique.has(key)) unique.set(key,value.trim().toLowerCase());}
  if(!unique.size) fail('没有可入队地址');
  const fingerprint=await digest(JSON.stringify([subject,body,format,name,address]));
  const audienceHash=await digest(JSON.stringify([senders,[...unique]]));
  // Recover a partial import ONLY if both confirmed content and recipient set are unchanged.
  const existing=await p(db,'SELECT id,state,audience_fingerprint FROM mq_campaign WHERE fingerprint=?',fingerprint).first();
  if(existing&&(existing.state!=='importing'||existing.audience_fingerprint!==audienceHash))fail('相同内容已存在任务，请使用原任务',409);
  const id=existing?.id||uid();
  if(!existing) await p(db,"INSERT INTO mq_campaign(id,fingerprint,audience_fingerprint,subject,body,format,name,address,state,created) VALUES(?,?,?,?,?,?,?,?,'importing',?)",id,fingerprint,audienceHash,subject,body,format,name,address,now).run();
  const stored=new Set((await p(db,'SELECT mailbox FROM mq_target WHERE campaign=?',id).all()).results.map(r=>r.mailbox));
  let i=0, statements=[];
  for(const [key,email] of unique) {
    const sender=senders[i++%senders.length];
    if(stored.has(key))continue;
    const target=uid(), token=uid()+uid();
    statements.push(p(db,'INSERT OR IGNORE INTO mq_target(id,campaign,email,mailbox,sender,domain,category,provider,message_id,token) SELECT ?,?,?,?,?,?,?,?,?,? WHERE NOT EXISTS(SELECT 1 FROM mq_suppression WHERE mailbox=?)',target,id,email,key,sender,domainOf(sender),category(email),providerOf(email),uid()+'@'+domainOf(sender),token,key));
    if(statements.length===100){await db.batch(statements);statements=[];}
  }
  if(statements.length)await db.batch(statements);
  await p(db,"UPDATE mq_campaign SET state='draft' WHERE id=? AND state='importing'",id).run();
  return {id,count:(await p(db,'SELECT COUNT(*) AS n FROM mq_target WHERE campaign=?',id).first()).n};
}
export async function suppress(db,email,reason,now=Date.now()){
  const key=mailbox(email);
  await db.batch([
    p(db,'INSERT OR IGNORE INTO mq_suppression(mailbox,reason,created) VALUES(?,?,?)',key,reason,now),
    p(db,"UPDATE mq_target SET state='suppressed' WHERE mailbox=? AND state='pending'",key)
  ]);
}
export async function unsubscribe(db,token,now=Date.now()){
  if(typeof token!=='string'||!/^[0-9a-f-]{72}$/i.test(token))return false;
  const row=await p(db,'SELECT mailbox FROM mq_target WHERE token=? AND attempt_at IS NOT NULL',token).first();
  if(!row)return false;
  await suppress(db,row.mailbox,'unsubscribe',now);return true;
}
// Feed only a fresh provider dashboard reading and verified opt-out/feedback state.
// A stale account usage check fails closed; marketing never consumes the transactional reserve.
export async function checkpoint(db,{providerUsed,feedbackVerified,previousTaskAt},now=Date.now()){
  if(!Number.isInteger(providerUsed)||providerUsed<0||providerUsed>3000||feedbackVerified!==true)fail('需要核对实时邮局额度及反馈通道');
  if(await p(db,"SELECT 1 AS n FROM mq_target WHERE state='reserved' LIMIT 1").first())fail('发信状态未确认，禁止更新检查点',409);
  if(previousTaskAt!==undefined&&(!Number.isSafeInteger(previousTaskAt)||previousTaskAt<0||previousTaskAt>now))fail('上一轮任务时间无效');
  await p(db,"UPDATE mq_control SET provider_used=?,health_at=?,feedback_ok=1,reason='',last_stop=MAX(last_stop,?) WHERE id=1",providerUsed,now,previousTaskAt||0).run();
}
export async function startRound(db,id,limit,now=Date.now()){
  if(!Number.isInteger(limit)||limit<1||limit>100)fail('首次分批任务最多100封，后续须核查反馈');
  const result=await p(db,`UPDATE mq_campaign SET state='running',round_started=?,round_limit=?,round_used=0,last_reason=NULL
    WHERE id=? AND state IN ('draft','paused','ready') AND EXISTS(SELECT 1 FROM mq_target t WHERE t.campaign=mq_campaign.id AND t.state='pending')
    AND NOT EXISTS(SELECT 1 FROM mq_campaign WHERE state='running')
    AND NOT EXISTS(SELECT 1 FROM mq_target WHERE state IN ('reserved','uncertain'))
    AND EXISTS(SELECT 1 FROM mq_control WHERE id=1 AND feedback_ok=1 AND health_at>? AND provider_used<2500 AND (last_stop=0 OR last_stop<=?)) RETURNING id`,now,limit,id,now-FRESH,now-DAY).first();
  if(!result)fail('任务未启动：检查24小时间隔、反馈通道、账户额度及未确认投递',409);
  return result;
}
export async function pause(db,reason,now=Date.now()){
  await db.batch([
    p(db,"UPDATE mq_control SET last_stop=?,reason=? WHERE id=1 AND EXISTS(SELECT 1 FROM mq_campaign WHERE state='running')",now,reason),
    p(db,"UPDATE mq_campaign SET state='paused',last_reason=? WHERE state='running'",reason)
  ]);
}
export async function reserve(db,now=Date.now()){
  // A fresh human-verified Postal snapshot + all claims since that snapshot.
  // Includes accepted, failed and unresolved attempts plus conservative transactional reserve.
  return p(db,`UPDATE mq_target SET state='reserved',attempt_at=?
    WHERE id=(SELECT t.id FROM mq_target t
      JOIN mq_campaign c ON c.id=t.campaign AND c.state='running'
      JOIN mq_control s ON s.id=1
      WHERE t.state='pending' AND c.round_used<c.round_limit
      AND s.feedback_ok=1 AND s.health_at>? AND s.provider_used<2500
      AND NOT EXISTS(SELECT 1 FROM mq_suppression WHERE mailbox=t.mailbox)
      AND NOT EXISTS(SELECT 1 FROM mq_target WHERE state IN ('reserved','uncertain'))
      AND (SELECT COUNT(*) FROM mq_target a WHERE a.attempt_at>?)<2500
      AND (SELECT COUNT(*) FROM mq_target a WHERE a.attempt_at>=s.health_at)+s.provider_used<2500
      AND (SELECT COUNT(*) FROM mq_target a WHERE a.domain=t.domain AND a.provider=t.provider AND a.attempt_at>?) < CASE t.category WHEN 'qq' THEN 1000 ELSE 500 END
      ORDER BY t.id LIMIT 1) AND state='pending' RETURNING *`,now,now-FRESH,now-HOUR,now-DAY).first();
}
export async function accepted(db,t,now=Date.now()){
  await db.batch([
    p(db,"UPDATE mq_campaign SET round_used=round_used+1 WHERE id=? AND EXISTS(SELECT 1 FROM mq_target WHERE id=? AND state='reserved')",t.campaign,t.id),
    p(db,"UPDATE mq_target SET state='accepted',accepted_at=? WHERE id=? AND state='reserved'",now,t.id),
    p(db,"UPDATE mq_control SET last_stop=MAX(last_stop,?) WHERE id=1 AND EXISTS(SELECT 1 FROM mq_campaign WHERE id=? AND state='paused')",now,t.campaign)
  ]);
  const c=await p(db,'SELECT state,round_used,round_limit FROM mq_campaign WHERE id=?',t.campaign).first();
  if(c?.state==='running'&&c.round_used>=c.round_limit){
    await db.batch([
      p(db,'UPDATE mq_control SET last_stop=? WHERE id=1',now),
      p(db,"UPDATE mq_campaign SET state=CASE WHEN EXISTS(SELECT 1 FROM mq_target WHERE campaign=? AND state='pending') THEN 'ready' ELSE 'complete' END WHERE id=? AND state='running'",t.campaign,t.campaign)
    ]);
  }
}
export async function markUncertain(db,t,now=Date.now()){
  await p(db,"UPDATE mq_target SET state='uncertain' WHERE id=? AND state='reserved'",t.id).run();
  await pause(db,'SMTP结果未确认：请核对邮局记录，禁止自动重试',now);
}
export async function queueTick(db,deliver,now=Date.now()){
  const stale=await p(db,"SELECT * FROM mq_target WHERE state='reserved' AND attempt_at<? LIMIT 1",now-120000).first();
  if(stale){await markUncertain(db,stale,now);return 'uncertain';}
  if(await p(db,"SELECT 1 AS n FROM mq_target WHERE state='reserved' LIMIT 1").first())return 'busy';
  const job=await reserve(db,now);
  if(!job) {
    const running=await p(db,"SELECT id FROM mq_campaign WHERE state='running'").first();
    if(running && !await p(db,"SELECT 1 AS n FROM mq_target WHERE campaign=? AND state='pending' LIMIT 1",running.id).first()){
      await db.batch([p(db,'UPDATE mq_control SET last_stop=? WHERE id=1',now),p(db,"UPDATE mq_campaign SET state='complete' WHERE id=? AND state='running'",running.id)]);
    } else if(running) {
      const h=await p(db,'SELECT health_at,feedback_ok FROM mq_control WHERE id=1').first();
      if(!h.feedback_ok||h.health_at<=now-FRESH)await pause(db,'邮局额度或反馈检查已过期',now);
    }
    return 'idle';
  }
  const campaign=await p(db,'SELECT * FROM mq_campaign WHERE id=?',job.campaign).first();
  // Recheck suppressions right before the SMTP call.
  if(await p(db,'SELECT 1 AS n FROM mq_suppression WHERE mailbox=?',job.mailbox).first()){
    await p(db,"UPDATE mq_target SET state='suppressed' WHERE id=? AND state='reserved'",job.id).run();return 'suppressed';
  }
  if(campaign?.state!=='running' || !await p(db,"SELECT 1 AS n FROM mq_campaign c JOIN mq_control h ON h.id=1 WHERE c.id=? AND c.state='running' AND h.feedback_ok=1 AND h.health_at>?",job.campaign,Date.now()-FRESH).first()){
    await markUncertain(db,job,Date.now());return 'uncertain';
  }
  try{await deliver(job,campaign);}
  catch{await markUncertain(db,job,Date.now());return 'uncertain';}
  await accepted(db,job,Date.now());return 'accepted';
}
export async function status(db){
  // Limit campaigns before joining targets, then count all six states in
  // one indexed pass per campaign instead of six correlated scans.
  const {results}=await p(db,`SELECT c.id,c.subject,c.state,c.created,c.round_used,c.round_limit,c.last_reason,
    COUNT(CASE WHEN t.state='pending' THEN 1 END) AS pending,
    COUNT(CASE WHEN t.accepted_at IS NOT NULL THEN 1 END) AS accepted,
    COUNT(CASE WHEN t.delivered_at IS NOT NULL THEN 1 END) AS delivered,
    COUNT(CASE WHEN t.state='failed' THEN 1 END) AS failed,
    COUNT(CASE WHEN t.state IN ('reserved','uncertain') THEN 1 END) AS unresolved,
    COUNT(CASE WHEN t.state='suppressed' THEN 1 END) AS suppressed
    FROM (SELECT id,subject,state,created,round_used,round_limit,last_reason
          FROM mq_campaign ORDER BY created DESC LIMIT 30) c
    LEFT JOIN mq_target t ON t.campaign=c.id
    GROUP BY c.id ORDER BY c.created DESC`).all();
  const control=await p(db,'SELECT last_stop,health_at,provider_used,feedback_ok,reason FROM mq_control WHERE id=1').first();
  const now=Date.now();
  const {results:usage}=await p(db,`SELECT domain,category,provider,COUNT(*) AS attempts FROM mq_target WHERE attempt_at>? GROUP BY domain,category,provider ORDER BY domain,provider`,now-DAY).all();
  const recent=await p(db,'SELECT COUNT(*) AS n FROM mq_target WHERE attempt_at>?',now-HOUR).first();
  const blocked=await p(db,'SELECT COUNT(*) AS n FROM mq_suppression').first();
  return {campaigns:results,control,limits:LIMITS,usage,lastHour:recent.n,suppressedCount:blocked.n};
}
export async function processFeedback(db,event,now=Date.now()){
  if(!event||typeof event.uuid!=='string'||event.uuid.length>128||!['MessageBounced','MessageDeliveryFailed','MessageDelayed','MessageHeld','MessageSent','MessageComplaint','SendLimitApproaching','SendLimitExceeded'].includes(event.event))return false;
  // Account-wide, signed provider alerts stop every marketing sender, including if
  // the alert was caused by unrelated transactional mail. No failover to a new sender.
  if(['SendLimitApproaching','SendLimitExceeded'].includes(event.event)){
    const safe=' NOT EXISTS(SELECT 1 FROM mq_feedback WHERE event_id=?)';
    await db.batch([
      p(db,"UPDATE mq_control SET last_stop=?,feedback_ok=0,reason='邮局额度预警或超限，已停止所有营销任务' WHERE id=1 AND"+safe,now,event.uuid),
      p(db,"UPDATE mq_campaign SET state='paused',last_reason='邮局额度预警或超限' WHERE state='running' AND"+safe,event.uuid),
      p(db,'INSERT OR IGNORE INTO mq_feedback(event_id,event,created) VALUES(?,?,?)',event.uuid,event.event,now)
    ]);return true;
  }
  const msg=event.payload?.original_message||event.payload?.message;
  if(!msg||msg.direction!=='outgoing'||typeof msg.message_id!=='string'||typeof msg.to!=='string')return false;
  const target=await p(db,'SELECT * FROM mq_target WHERE message_id=? AND attempt_at IS NOT NULL',msg.message_id.replace(/^<|>$/g,'')).first();
  if(!target||mailbox(msg.to)!==target.mailbox)return false;
  const statements=[];
  const guard=' NOT EXISTS(SELECT 1 FROM mq_feedback WHERE event_id=?)';
  if(['MessageBounced','MessageDeliveryFailed','MessageComplaint'].includes(event.event)){
    statements.push(p(db,'INSERT OR IGNORE INTO mq_suppression(mailbox,reason,created) SELECT ?,?,? WHERE'+guard,target.mailbox,event.event,now,event.uuid));
    statements.push(p(db,"UPDATE mq_target SET state='suppressed' WHERE mailbox=? AND state='pending' AND"+guard,target.mailbox,event.uuid));
    statements.push(p(db,"UPDATE mq_target SET state='failed' WHERE id=? AND state IN ('accepted','reserved') AND"+guard,target.id,event.uuid));
  }
  if(event.event==='MessageSent')statements.push(p(db,"UPDATE mq_target SET delivered_at=? WHERE id=? AND"+guard,now,target.id,event.uuid));
  if(event.event!=='MessageSent'){
    statements.push(p(db,"UPDATE mq_control SET last_stop=?,feedback_ok=0,reason='邮局反馈异常，待复核' WHERE id=1 AND"+guard,now,event.uuid));
    statements.push(p(db,"UPDATE mq_campaign SET state='paused',last_reason='邮局反馈异常，待复核' WHERE state='running' AND"+guard,event.uuid));
  }
  statements.push(p(db,'INSERT OR IGNORE INTO mq_feedback(event_id,event,created) VALUES(?,?,?)',event.uuid,event.event,now));
  await db.batch(statements);
  return true;
}

export async function replyUnsubscribe(db, envelopeFrom, envelopeTo, mail, now=Date.now()){
  const first=String(mail.text||'').trim().split(/\r?\n/)[0].trim();
  if(!/^(退订|取消订阅|unsubscribe)[。.!！\s]*$/i.test(first)||typeof mail.inReplyTo!=='string')return false;
  if(!await p(db,"SELECT name FROM sqlite_master WHERE type='table' AND name='mq_target'").first())return false;
  const id=mail.inReplyTo.replace(/^<|>$/g,'');
  const row=await p(db,'SELECT mailbox,sender FROM mq_target WHERE message_id=? AND attempt_at IS NOT NULL',id).first();
  try{if(!row||mailbox(envelopeFrom)!==row.mailbox||mailbox(mail.from?.address)!==row.mailbox||String(envelopeTo).toLowerCase()!==row.sender)return false;}
  catch{return false;}
  await suppress(db,row.mailbox,'reply-unsubscribe',now);return true;
}

// Only for a single self-owned mailbox, never a contact-list submission.
// Test attempts are counted alongside campaign attempts and can't be retried automatically.
export async function reserveOwnerTest(db,data,admin,approvedSender,now=Date.now()){
  const email=mailbox(admin),sender=String(approvedSender||'').toLowerCase(),domain=domainOf(sender);
  mailbox(sender);
  if(data.confirm!==true||!Number.isInteger(data.providerUsed)||data.providerUsed<0||data.providerUsed>=2500)fail('请确认自有邮箱及最新实际邮局额度');
  if(!data.subject||typeof data.body!=='string'||data.body.length>49000)fail('测试内容无效');
  const id=uid(),job=uid(),token=uid()+uid(),mid=uid()+'@'+domain;
  const fingerprint=await digest('owner-test:'+domain+':'+Math.floor(now/DAY));
  const subject='[自有邮箱测试] '+String(data.subject).slice(0,150);
  await db.batch([
    p(db,`INSERT OR IGNORE INTO mq_campaign(id,fingerprint,audience_fingerprint,subject,body,format,name,address,state,created,round_limit) SELECT ?,?,?,?,?,?,?,?,'test',?,1
      WHERE NOT EXISTS(SELECT 1 FROM mq_campaign WHERE state='running')
      AND NOT EXISTS(SELECT 1 FROM mq_target WHERE state IN ('reserved','uncertain'))
      AND NOT EXISTS(SELECT 1 FROM mq_target t JOIN mq_campaign c ON c.id=t.campaign WHERE c.state='test' AND t.domain=? AND t.attempt_at>?)
      AND (SELECT COUNT(*) FROM mq_target WHERE attempt_at>?)<2500
      AND (SELECT COUNT(*) FROM mq_target WHERE domain=? AND provider=? AND attempt_at>?) < ?
      AND NOT EXISTS(SELECT 1 FROM mq_suppression WHERE mailbox=?)`,id,fingerprint,fingerprint,subject,data.body,data.format||'text',String(data.name||''),String(data.address||''),now,domain,now-DAY,now-HOUR,domain,providerOf(email),now-DAY,category(email)==='qq'?1000:500,email),
    p(db,`INSERT INTO mq_target(id,campaign,email,mailbox,sender,domain,category,provider,state,attempt_at,message_id,token)
      SELECT ?,?,?,?,?,?,?,?,'reserved',?,?,? WHERE EXISTS(SELECT 1 FROM mq_campaign WHERE id=? AND state='test')`,job,id,email,email,sender,domain,category(email),providerOf(email),now,mid,token,id)
  ]);
  const target=await p(db,'SELECT * FROM mq_target WHERE id=?',job).first();
  if(!target)fail('该域名测试已提交或存在未确认结果，请勿重复发送',409);
  const campaign=await p(db,'SELECT * FROM mq_campaign WHERE id=?',id).first();
  return {target,campaign};
}
