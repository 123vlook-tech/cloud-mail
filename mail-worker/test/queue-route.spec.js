import { env, SELF } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import jwt from '../src/utils/jwt-utils';
import KvConst from '../src/const/kv-const';
import { saveProfile } from '../src/service/smtp-settings';
import { ensureQueue, checkpoint, reserve } from '../src/service/marketing-queue';
import { callbackToken } from '../src/service/marketing-feedback';
async function request(email,path,method='GET',data){
  const headers={'Content-Type':'application/json'};
  if(email){
    const userId=42,token=crypto.randomUUID();
    headers.Authorization=await jwt.generateToken({env},{userId,token},60);
    await env.kv.put(KvConst.AUTH_INFO+userId,JSON.stringify({user:{email,userId},tokens:[token],refreshTime:new Date().toISOString()}));
  }
  return SELF.fetch('https://example.com/api'+path,{method,headers,body:data===undefined?undefined:JSON.stringify(data)});
}
describe('durable mail queue Cloudflare D1 integration',()=>{
  it('requires administrator and stays disabled until live configuration and explicit approval',async()=>{
    expect((await (await request(null,'/marketing/queue')).json()).code).toBe(401);
    expect((await (await request('someone@example.com','/marketing/queue')).json()).code).toBe(403);
    const status=await (await request(env.admin,'/marketing/queue')).json();
    expect(status.data.liveConfigured).toBe(false);
    const sender='news@example.com';
    await saveProfile(env,{domain:'example.com',host:'smtp.example.com',port:2525,mode:'starttls',sender,user:'mock-user',password:'synthetic-password'});
    const draft={subject:'Mock campaign',body:'Synthetic test only',format:'text',consent:true,recipients:['one@qq.com','two@example.com','o.n.e+tag@gmail.com','one@googlemail.com'],excluded:['two@example.com'],senders:[sender]};
    const saved=await (await request(env.admin,'/marketing/queue','POST',draft)).json();
    expect(saved.code).toBe(200);expect(saved.data.count).toBe(2);
    expect((await (await request(env.admin,'/marketing/queue/start','POST',{id:saved.data.id,limit:1,confirm:true})).json()).code).toBe(409);
    const newStatus=await (await request(env.admin,'/marketing/queue')).json();expect(newStatus.data.campaigns[0].pending).toBe(2);expect(newStatus.data.campaigns[0].accepted).toBe(0);
    await checkpoint(env.db,{providerUsed:10,feedbackVerified:true});expect(await reserve(env.db)).toBeNull();
    const direct=await (await request(env.admin,'/marketing/send','POST',{sender,to:'other@example.com',subject:'test',body:'test'})).json();
    expect(direct.code).toBe(403);
  });
  it('rejects unsigned feedback without accepting any instructions',async()=>{
    const r=await request(null,'/marketing-postal-feedback/'+await callbackToken(env),'POST',{event:'MessageBounced'});
    expect(r.status).toBe(401);
  });
  it('public unsubscribe GET never performs an unsubscribe; fake token is harmless',async()=>{
    await ensureQueue(env.db);
    const token=crypto.randomUUID()+crypto.randomUUID();
    const res=await request(null,'/marketing-unsubscribe/'+token);
    expect(res.status).toBe(200);expect(await res.text()).toContain('确认退订');
    expect((await env.db.prepare('SELECT count(*) n FROM mq_suppression').first()).n).toBe(0);
    const post=await request(null,'/marketing-unsubscribe/'+token,'POST',{});
    expect(post.status).toBe(200);expect((await env.db.prepare('SELECT count(*) n FROM mq_suppression').first()).n).toBe(0);
  });
});
