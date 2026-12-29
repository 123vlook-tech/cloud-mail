import app from '../hono/hono';
import result from '../model/result';
import BizError from '../error/biz-error';
import { bodyLimit } from 'hono/body-limit';
import { ensureQueue, createDraft, checkpoint, startRound, pause, suppress, status, unsubscribe, processFeedback } from '../service/marketing-queue';
import { verifyPostal, callbackToken, validCallbackToken } from '../service/marketing-feedback';
import { listProfiles } from '../service/smtp-settings';
import { renderCampaign } from '../service/campaign-content';
import { ownerTest } from '../service/marketing-dispatch';

import { feedbackConfigured, liveConfigured } from '../service/marketing-config';
const admin=async(c,next)=>{
  if(!c.env.admin||c.get('user')?.email!==c.env.admin)return c.json(result.fail('仅管理员可操作',403));
  c.header('Cache-Control','no-store');
  await ensureQueue(c.env.db);await next();
};
app.use('/marketing/queue',admin);
app.use('/marketing/queue/*',admin);
const small=bodyLimit({maxSize:320000,onError:c=>c.json(result.fail('请求过长',400))});
const draftLimit=bodyLimit({maxSize:2500000,onError:c=>c.json(result.fail('名单过长',400))});
app.get('/marketing/queue',async c=>c.json(result.ok({...await status(c.env.db),liveConfigured:liveConfigured(c.env),feedbackConfigured:feedbackConfigured(c.env)})));
app.post('/marketing/queue',draftLimit,async c=>{
  const data=await c.req.json();renderCampaign(data);
  const profiles=await listProfiles(c.env);
  const approved=profiles.filter(p=>p.sender&&p.sender.split('@')[1]?.toLowerCase()===p.domain).map(p=>p.sender.toLowerCase());
  return c.json(result.ok(await createDraft(c.env.db,data,approved)));
});
app.post('/marketing/queue/test',small, async c=>{
  if(!feedbackConfigured(c.env))throw new BizError('请先配置固定的邮局签名公钥及自有退订地址',409);
  const data=await c.req.json();renderCampaign(data);
  return c.json(result.ok(await ownerTest(c.env,data)));
});
app.post('/marketing/queue/checkpoint',small,async c=>{
  if(!liveConfigured(c.env))throw new BizError('尚未配置真实邮局反馈验证和生产开关',409);
  const data=await c.req.json();
  const control=await c.env.db.prepare('SELECT last_stop FROM mq_control WHERE id=1').first();
  if(!control.last_stop && (!Number.isSafeInteger(data.previousTaskAt)||data.previousTaskAt<0||data.previousTaskAt>Date.now()))throw new BizError('首次启动前必须核实上一轮营销任务完成时间（无历史填0）',400);
  await checkpoint(c.env.db,data);
  return c.json(result.ok());
});
app.post('/marketing/queue/start',small,async c=>{
  if(!liveConfigured(c.env))throw new BizError('队列仅允许草稿与本地测试，正式发送尚未启用',409);
  const data=await c.req.json();
  if(data.confirm!==true)throw new BizError('请确认本轮任务',400);
  const proof=await c.env.db.prepare(`SELECT COUNT(DISTINCT t.domain) AS missing FROM mq_target t WHERE t.campaign=? AND NOT EXISTS(
    SELECT 1 FROM mq_target own JOIN mq_campaign test ON test.id=own.campaign AND test.state='test'
    WHERE own.domain=t.domain AND own.delivered_at>?
  )`).bind(data.id,Date.now()-7*86400000).first();
  if(proof.missing)throw new BizError('每个发件域名都必须先完成真实自有邮箱投递及签名回调验证',409);
  return c.json(result.ok(await startRound(c.env.db,data.id,data.limit)));
});
app.post('/marketing/queue/pause',small,async c=>{
  await pause(c.env.db,'管理员暂停');
  return c.json(result.ok());
});
app.post('/marketing/queue/suppress',small,async c=>{
  const data=await c.req.json();
  if(!['unsubscribe','bounce','complaint','prior-contact'].includes(data.reason)||!Array.isArray(data.emails)||data.emails.length>1000)throw new BizError('排除名单无效',400);
  for(const email of data.emails)await suppress(c.env.db,email,data.reason);
  return c.json(result.ok());
});
const noCache = c=>{c.header('Cache-Control','no-store');c.header('Referrer-Policy','no-referrer');c.header('Content-Security-Policy',"default-src 'none'; style-src 'unsafe-inline'; form-action 'self'");};
app.get('/marketing-unsubscribe/:token',async c=>{
  noCache(c);
  return c.html('<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>退订营销邮件</title><main style="font:16px sans-serif;max-width:480px;margin:5rem auto;padding:20px"><h1>不再接收营销邮件</h1><p>此操作不会影响您的账户服务及账单通知。</p><form method="post"><button type="submit">确认退订</button></form></main></html>');
});
app.post('/marketing-unsubscribe/:token', bodyLimit({maxSize:1024}),async c=>{
  noCache(c);await ensureQueue(c.env.db);
  await unsubscribe(c.env.db,c.req.param('token'));
  // Deliberately do not reveal whether a token or address exists.
  return c.html('<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>已处理</title><main style="font:16px sans-serif;max-width:480px;margin:5rem auto;padding:20px"><h1>退订请求已处理</h1><p>您的账户和服务通知不受影响。</p></main>');
});
app.get('/marketing/queue/callback',async c=>{
  const url=new URL(c.req.url);
  return c.json(result.ok({url:url.origin+'/api/marketing-postal-feedback/'+await callbackToken(c.env)}));
});
app.post('/marketing-postal-feedback/:token',small, async c=>{
  if(!await validCallbackToken(c.env,c.req.param('token')))return c.text('Invalid callback',401);
  const body=await c.req.text();
  if(!await verifyPostal(body,c.req.header('X-Postal-Signature-256'),c.req.header('X-Postal-Signature-KID'),c.env.marketing_postal_jwk))return c.text('Invalid signature',401);
  await ensureQueue(c.env.db);
  await processFeedback(c.env.db,JSON.parse(body));
  return c.text('OK');
});
