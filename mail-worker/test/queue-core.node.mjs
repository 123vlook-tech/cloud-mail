import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ensureQueue, mailbox, category, providerOf, createDraft, suppress, checkpoint, startRound, reserve, accepted, pause, markUncertain, unsubscribe, queueTick, status, processFeedback } from '../src/service/marketing-queue.js';
import { verifyPostal } from '../src/service/marketing-feedback.js';
import { makeMessage } from '../src/service/smtp-message.js';
const senders=['news@a.example','news@b.example','news@c.example','news@d.example'];
const DAY=86400000;
function fixture(){
  const sql=new DatabaseSync(':memory:');
  const db={
    prepare(query){const stmt=(args=[])=>({bind:(...args)=>stmt(args),first:async()=>sql.prepare(query).get(...args)||null,all:async()=>({results:sql.prepare(query).all(...args)}),run:async()=>sql.prepare(query).run(...args)});return stmt();},
    async batch(items){sql.exec('BEGIN IMMEDIATE');try{const r=[];for(const item of items)r.push(await item.run());sql.exec('COMMIT');return r;}catch(e){sql.exec('ROLLBACK');throw e;}}
  };
  return {db,sql};
}
const form=(recipients,extras={})=>({subject:'QA sample',body:'Synthetic content only',format:'text',name:'QA',address:'',recipients,excluded:[],senders,consent:true,...extras});
async function setup(recipients=['one@qq.com','two@gmail.com','three@example.com'],extras={}){
  const f=fixture();await ensureQueue(f.db);const draft=await createDraft(f.db,form(recipients,extras),senders);return {...f,draft};
}
test('canonical Gmail aliases, QQ providers and exact prior-contact exclusions',async()=>{
  assert.equal(mailbox('A.b+tag@GoogleMail.com'),'ab@gmail.com');assert.equal(category('a@FOXMAIL.com'),'qq');assert.equal(category('a@outlook.com'),'other');
  const {db,draft,sql}=await setup(['A.b@gmail.com','ab+1@googlemail.com','first@qq.com','prior@example.com'],{excluded:['prior@example.com']});assert.equal(draft.count,2);
  assert.equal((await status(db)).campaigns[0].pending,2);assert.equal(sql.prepare('SELECT COUNT(DISTINCT domain) n FROM mq_target').get().n,2);
  await assert.rejects(createDraft(db,form(['a@example.com']),senders),/相同内容/);
  await assert.rejects(createDraft(db,form(['a@example.com'],{subject:'no consent',consent:false}),senders),/许可/);
});
test('draft and stale provider health cannot submit, last round requires 24 hours',async()=>{
  const {db,draft}=await setup();
  const now=Date.now();assert.equal(await reserve(db,now),null);
  await assert.rejects(startRound(db,draft.id,1,now),/未启动/);
  await checkpoint(db,{providerUsed:20,feedbackVerified:true},now);
  await startRound(db,draft.id,1,now);
  const selected=await reserve(db,now+10);assert.ok(selected);
  await accepted(db,selected,now+20);
  assert.equal((await status(db)).campaigns[0].state,'ready');
  await checkpoint(db,{providerUsed:10,feedbackVerified:true},now+10000);
  await assert.rejects(startRound(db,draft.id,1,now+10000),/24小时/);
  await checkpoint(db,{providerUsed:10,feedbackVerified:true},now+DAY+30);
  await startRound(db,draft.id,1,now+DAY+30);
});
test('atomic claim prevents duplicate concurrent submissions; crash never retries',async()=>{
  const {db,draft}=await setup();const now=Date.now();
  await checkpoint(db,{providerUsed:40,feedbackVerified:true},now);await startRound(db,draft.id,5,now);
  const results=await Promise.all(Array.from({length:12},()=>reserve(db,now)));
  assert.equal(results.filter(Boolean).length,1);
  let calls=0;assert.equal(await queueTick(db,async()=>++calls,now+121000),'uncertain');assert.equal(calls,0);
  assert.equal((await status(db)).campaigns[0].unresolved,1);
  assert.equal(await reserve(db,now+125000),null);
  await assert.rejects(startRound(db,draft.id,1,now+DAY+121100),/未启动/);
});
test('SMTP rejection or ambiguity pauses all domains; no automatic retry',async()=>{
  const {db,draft}=await setup();const now=Date.now();await checkpoint(db,{providerUsed:10,feedbackVerified:true},now);await startRound(db,draft.id,5,now);
  let calls=0;assert.equal(await queueTick(db,async()=>{calls++;throw Error('simulated timeout');},now),'uncertain');
  assert.equal(await queueTick(db,async()=>calls++,now+1000),'idle');assert.equal(calls,1);
  assert.equal((await status(db)).campaigns[0].state,'paused');
});
function history(sql,number,domain,cat,at,provider=cat==='qq'?'qq':'unknown'){
  sql.exec('BEGIN');try{const s=sql.prepare("INSERT INTO mq_target(id,campaign,email,mailbox,sender,domain,category,provider,state,attempt_at,message_id,token) VALUES(?,?,?,?,?,?,?,?,'accepted',?,?,?)");
  for(let i=0;i<number;i++){const id=crypto.randomUUID();s.run(id,'history',id+'@example.com',id+'@example.com','news@'+domain,domain,cat,provider,at,id+'@'+domain,id+id);}sql.exec('COMMIT');}catch(e){sql.exec('ROLLBACK');throw e;}
}
for(const [cat,number,rcpt] of [['qq',1000,'name@qq.com'],['other',500,'name@example.com']]){
  test('rolling per-domain '+cat+' maximum rejects exactly at '+number,async()=>{
    const {db,sql,draft}=await setup([rcpt],{senders:[senders[0]]});
    const now=Date.now();history(sql,number,'a.example',cat,now-2*3600000);
    await checkpoint(db,{providerUsed:1,feedbackVerified:true},now);await startRound(db,draft.id,5,now);assert.equal(await reserve(db,now),null);
    // Once the rolling daily window has genuinely expired, the same assigned sender is eligible.
    await checkpoint(db,{providerUsed:1,feedbackVerified:true},now+DAY);
    assert.ok(await reserve(db,now+DAY));
  });
}
test('aggregate hourly limit and common provider headroom are enforced',async()=>{
  const {db,sql,draft}=await setup(['one@qq.com']);const now=Date.now();
  for(const domain of ['z.example','y.example','x.example','w.example'])history(sql,625,domain,'qq',now-10000);
  await checkpoint(db,{providerUsed:20,feedbackVerified:true},now);await startRound(db,draft.id,10,now);
  assert.equal(await reserve(db,now),null);
  await checkpoint(db,{providerUsed:2499,feedbackVerified:true},now+3600001);
  const one=await reserve(db,now+3600001);assert.ok(one);await accepted(db,one,now+3600002);
  assert.equal(await reserve(db,now+3600003),null);
});
test('global suppressions block aliases, plus irreversible one-click opt-out',async()=>{
  const {db,draft}=await setup(['a.b@gmail.com','two@qq.com']);const now=Date.now();
  await suppress(db,'ab+anything@googlemail.com','unsubscribe',now);
  await checkpoint(db,{providerUsed:10,feedbackVerified:true},now);await startRound(db,draft.id,5,now);
  const job=await reserve(db,now);assert.equal(job.email,'two@qq.com');await accepted(db,job,now);
  assert.equal(await unsubscribe(db,'bad-token',now),false);
  assert.equal(await unsubscribe(db,job.token,now),true);
  const other=await createDraft(db,form(['a.b@gmail.com','two@qq.com','three@example.com'],{subject:'New content'}),senders,now);
  assert.equal(other.count,1);
});
test('signed provider events bind to actual message ID and mailbox and deduplicate',async()=>{
  const {db,draft,sql}=await setup(['one@qq.com','two@example.com']);
  const now=Date.now();await checkpoint(db,{providerUsed:10,feedbackVerified:true},now);await startRound(db,draft.id,8,now);
  const job=await reserve(db,now);await accepted(db,job,now);
  const payload={uuid:crypto.randomUUID(),event:'MessageBounced',payload:{original_message:{direction:'outgoing',message_id:job.message_id,to:job.email}}};
  const keys=await crypto.subtle.generateKey({name:'RSASSA-PKCS1-v1_5',modulusLength:2048,publicExponent:new Uint8Array([1,0,1]),hash:'SHA-256'},true,['sign','verify']);
  const jwk={...await crypto.subtle.exportKey('jwk',keys.publicKey),kid:'pinned-key'};
  const body=JSON.stringify(payload);const sig=Buffer.from(await crypto.subtle.sign('RSASSA-PKCS1-v1_5',keys.privateKey,new TextEncoder().encode(body))).toString('base64');
  assert.equal(await verifyPostal(body,sig,'pinned-key',jwk),true);
  assert.equal(await verifyPostal(body+' ',sig,'pinned-key',jwk),false);
  assert.equal(await verifyPostal(body,sig,'unknown-key',jwk),false);
  assert.equal(await processFeedback(db,{...payload,payload:{original_message:{...payload.payload.original_message,to:'wrong@qq.com'}}},now),false);
  assert.equal(await processFeedback(db,payload,now),true);assert.equal(await processFeedback(db,payload,now+1),true);
  assert.equal(sql.prepare('SELECT count(*) n FROM mq_feedback').get().n,1);
  assert.equal(sql.prepare('SELECT count(*) n FROM mq_suppression').get().n,1);
  assert.equal((await status(db)).campaigns[0].state,'paused');assert.equal((await status(db)).control.feedback_ok,0);
});
test('MIME has deterministic message-id and standards one-click unsubscribe headers',()=>{
  const token=crypto.randomUUID()+crypto.randomUUID();
  const id=crypto.randomUUID()+'@a.example';
  const mail=makeMessage({sender:senders[0],recipients:['example@example.com'],subject:'test',text:'example',messageId:id,unsubscribeUrl:'https://mail.example/api/marketing-unsubscribe/'+token});
  const raw=[...mail.chunks()].join('');
  assert.equal(mail.id,'<'+id+'>');assert.ok(raw.includes('List-Unsubscribe-Post: List-Unsubscribe=One-Click'));assert.ok(raw.includes('List-Unsubscribe: <https://mail.example/api/marketing-unsubscribe/'+token+'>'));
  assert.throws(()=>makeMessage({sender:senders[0],recipients:['example@example.com'],subject:'test',messageId:'evil\r\nBcc: a@example.com'}));
});
test('24k synthetic inbox audience imports without touching real recipients; interrupted import resumes only exact input',async()=>{
  const {db,sql}=fixture();await ensureQueue(db);
  const addresses=Array.from({length:24146},(_,i)=>'synthetic-'+i+'@example.com');
  const realBatch=db.batch.bind(db);let once=true;let calls=0;
  db.batch=async items=>{if(++calls===3&&once){once=false;throw Error('simulated import interrupted');}return realBatch(items);};
  await assert.rejects(createDraft(db,form(addresses),senders),/interrupted/);
  assert.equal(sql.prepare('SELECT state FROM mq_campaign').get().state,'importing');
  assert.equal(sql.prepare('SELECT count(*) n FROM mq_target').get().n,200);
  await assert.rejects(createDraft(db,form(addresses.slice(1)),senders),/相同内容/);
  const result=await createDraft(db,form(addresses),senders);
  assert.equal(result.count,24146);assert.equal(sql.prepare('SELECT count(*) n FROM mq_campaign').get().n,1);
  assert.equal(sql.prepare('SELECT count(*) n FROM mq_target WHERE attempt_at IS NOT NULL').get().n,0);
});
test('reply opt-out must be an exact known campaign reply and mailbox',async()=>{
  const {replyUnsubscribe}=await import('../src/service/marketing-queue.js');
  const {db,draft,sql}=await setup(['one@qq.com','two@example.com']);const now=Date.now();
  await checkpoint(db,{providerUsed:10,feedbackVerified:true},now);await startRound(db,draft.id,3,now);
  const job=await reserve(db,now);await accepted(db,job,now);
  const mail={from:{address:job.email},inReplyTo:'<'+job.message_id+'>',text:'退订\r\nquoted text'};
  assert.equal(await replyUnsubscribe(db,'wrong@example.com',job.sender,mail,now),false);
  assert.equal(await replyUnsubscribe(db,job.email,job.sender,mail,now),true);
  assert.equal(sql.prepare('SELECT count(*) n FROM mq_suppression').get().n,1);
});
test('signed provider-wide limit events stop all domains even without a recipient',async()=>{
  const {db,draft}=await setup();const now=Date.now();
  await checkpoint(db,{providerUsed:10,feedbackVerified:true},now);await startRound(db,draft.id,5,now);
  const event={uuid:crypto.randomUUID(),event:'SendLimitApproaching',payload:{}};
  assert.equal(await processFeedback(db,event,now),true);
  assert.equal(await processFeedback(db,event,now+5),true);
  assert.equal(await reserve(db,now+10),null);
  const q=await status(db);assert.equal(q.campaigns[0].state,'paused');assert.equal(q.control.feedback_ok,0);assert.equal(q.control.last_stop,now);
});
test('previous real campaign completion seeds enforced 24h interval',async()=>{
  const {db,draft}=await setup();const now=Date.now();
  await checkpoint(db,{providerUsed:10,feedbackVerified:true,previousTaskAt:now-30*60000},now);
  await assert.rejects(startRound(db,draft.id,20,now),/24小时/);
  await checkpoint(db,{providerUsed:10,feedbackVerified:true},now+DAY);
  await startRound(db,draft.id,20,now+DAY);
});
test('callback capability is installation-specific and rejects forged tokens',async()=>{
  const {callbackToken,validCallbackToken}=await import('../src/service/marketing-feedback.js');
  const env={jwt_secret:'isolated-test',admin:'admin@example.com'};
  const value=await callbackToken(env);
  assert.equal(await validCallbackToken(env,value),true);
  assert.equal(await validCallbackToken({...env,admin:'other@example.com'},value),false);
  assert.equal(await validCallbackToken(env,'0'.repeat(64)),false);
});
test('owner testing can never choose an external recipient or retry the same domain',async()=>{
  const {reserveOwnerTest}=await import('../src/service/marketing-queue.js');
  const {db,sql}=fixture();await ensureQueue(db);const now=Date.now();
  const input={subject:'test',body:'synthetic only',recipient:'outside@example.com',confirm:true,providerUsed:10};
  const {target}=await reserveOwnerTest(db,input,'admin@example.com','news@a.example',now);
  assert.equal(target.email,'admin@example.com');
  await accepted(db,target,now);
  await assert.rejects(reserveOwnerTest(db,input,'admin@example.com','news@a.example',now+10),/已提交/);
  const second=await reserveOwnerTest(db,input,'admin@example.com','news@b.example',now+10);
  assert.equal(second.target.email,'admin@example.com');
  assert.equal(sql.prepare("SELECT COUNT(*) n FROM mq_target WHERE email='outside@example.com'").get().n,0);
});
test('per-provider grouping honors aliases; Gmail exhausted does not block a distinct provider',async()=>{
  assert.equal(providerOf('a@googlemail.com'),'gmail');
  assert.equal(providerOf('b@hotmail.com'),'microsoft');
  assert.equal(providerOf('c@live.com'),'microsoft');
  assert.equal(providerOf('d@126.com'),'netease');
  assert.equal(providerOf('e@163.com'),'netease');
  assert.equal(providerOf('f@foxmail.com'),'qq');
  assert.equal(providerOf('g@custom.example'),'unknown');
  const {db,sql,draft}=await setup(['one@googlemail.com','two@outlook.com'],{senders:[senders[0]]});
  const now=Date.now();history(sql,500,'a.example','other',now-2*3600000,'gmail');
  await checkpoint(db,{providerUsed:10,feedbackVerified:true},now);await startRound(db,draft.id,10,now);
  const next=await reserve(db,now);
  assert.equal(next.provider,'microsoft');
  await accepted(db,next,now+1);
  assert.equal(await reserve(db,now+2),null);
  assert.equal((await status(db)).usage.find(x=>x.provider==='gmail').attempts,500);
  assert.equal((await status(db)).usage.find(x=>x.provider==='microsoft').attempts,1);
});
test('unrecognized domains share one conservative quota and cannot be used to split limits',async()=>{
  const {db,sql,draft}=await setup(['u@custom-a.example','v@custom-b.example'],{senders:[senders[0]]});
  const now=Date.now();history(sql,500,'a.example','other',now-2*3600000,'unknown');
  await checkpoint(db,{providerUsed:10,feedbackVerified:true},now);await startRound(db,draft.id,10,now);
  assert.equal(await reserve(db,now),null);
});
test('in-place migration of old durable targets retains actual delivery and adds provider label',async()=>{
  const {db,sql}=fixture();
  sql.exec("CREATE TABLE mq_target (id TEXT PRIMARY KEY,campaign TEXT NOT NULL,email TEXT NOT NULL,mailbox TEXT NOT NULL,sender TEXT NOT NULL,domain TEXT NOT NULL,category TEXT NOT NULL CHECK(category IN ('qq','other')),state TEXT NOT NULL DEFAULT 'pending',attempt_at INTEGER,message_id TEXT UNIQUE NOT NULL,token TEXT UNIQUE NOT NULL,accepted_at INTEGER,delivered_at INTEGER,UNIQUE(campaign,mailbox))");
  sql.exec("INSERT INTO mq_target VALUES('legacy-1','past','one@GMAIL.com','one@gmail.com','news@a.example','a.example','other','accepted',100,'legacy@a.example','token',200,300)");
  await ensureQueue(db);await ensureQueue(db);
  const legacy=sql.prepare("SELECT provider,state,attempt_at,accepted_at,delivered_at FROM mq_target WHERE id='legacy-1'").get();
  assert.deepEqual({...legacy},{provider:'gmail',state:'accepted',attempt_at:100,accepted_at:200,delivered_at:300});
  assert.equal(sql.prepare('SELECT count(*) n FROM mq_schema').get().n,1);
});

test('queue status single-pass aggregates match original counts on a 19,307-recipient synthetic draft, all states, empty jobs and latest 30', async()=>{
  const {db,sql}=fixture(); await ensureQueue(db);
  const insertCampaign=sql.prepare("INSERT INTO mq_campaign (id,fingerprint,audience_fingerprint,subject,body,format,name,address,state,created) VALUES (?,?,?,'synthetic','fixture','text','','','draft',?)");
  const insertTarget=sql.prepare("INSERT INTO mq_target(id,campaign,email,mailbox,sender,domain,category,state,message_id,token,accepted_at,delivered_at) VALUES (?,?,?,?, 'news@a.example','a.example','other',?,?,?, ?,?)");
  sql.exec('BEGIN');
  try {
    for(let i=0;i<35;i++) insertCampaign.run('c'+i,'f'+i,'af'+i,i);
    const states=['pending','accepted','failed','reserved','uncertain','suppressed'];
    for(let i=0;i<19307;i++){
      const id='r'+i, email=id+'@example.test';
      insertTarget.run(id,'c34',email,email,states[i%6],id+'@a.example','token-'+id,i%3===0?123:null,i%7===0?456:null);
    }
    // Old campaign must remain excluded from the newest 30.
    insertTarget.run('old','c0','old@example.test','old@example.test','pending','old@a.example','old-token',null,null);
    sql.exec('COMMIT');
  }catch(e){sql.exec('ROLLBACK');throw e;}
  const original = sql.prepare(`SELECT c.id,c.subject,c.state,c.created,c.round_used,c.round_limit,c.last_reason,
    (SELECT COUNT(*) FROM mq_target WHERE campaign=c.id AND state='pending') AS pending,
    (SELECT COUNT(*) FROM mq_target WHERE campaign=c.id AND accepted_at IS NOT NULL) AS accepted,
    (SELECT COUNT(*) FROM mq_target WHERE campaign=c.id AND delivered_at IS NOT NULL) AS delivered,
    (SELECT COUNT(*) FROM mq_target WHERE campaign=c.id AND state='failed') AS failed,
    (SELECT COUNT(*) FROM mq_target WHERE campaign=c.id AND state IN ('reserved','uncertain')) AS unresolved,
    (SELECT COUNT(*) FROM mq_target WHERE campaign=c.id AND state='suppressed') AS suppressed
    FROM mq_campaign c ORDER BY created DESC LIMIT 30`).all();
  const actual = (await status(db)).campaigns;
  assert.deepEqual(actual,original);
  assert.equal(actual.length,30);
  assert.equal(actual[0].id,'c34');
  assert.equal(actual[1].pending,0);
  assert.equal(actual[1].accepted,0);
  assert.equal(actual[1].delivered,0);
  assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM mq_target').get().n,19308);
});
