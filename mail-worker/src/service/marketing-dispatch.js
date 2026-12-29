import { ensureQueue, queueTick, reserveOwnerTest, accepted, markUncertain } from './marketing-queue';
import { liveConfigured, feedbackConfigured } from './marketing-config';
import { loadProfile } from './smtp-settings';
import { renderCampaign } from './campaign-content';
import { sendSmtp } from './smtp';

export async function dispatchQueue(env) {
  if(!liveConfigured(env))return 'disabled';
  await ensureQueue(env.db);
  // Deliberately one reservation per tick; never rotate or retry on a failure.
  return queueTick(env.db,(job,campaign)=>deliver(env,job,campaign));
}
async function deliver(env,job,campaign){
    const profile=await loadProfile(env,job.domain);
    if(!profile.sender||profile.sender.toLowerCase()!==job.sender)throw new Error('SMTP sender changed');
    const link=env.marketing_public_origin+'/api/marketing-unsubscribe/'+job.token;
    const markup=renderCampaign(campaign);
    markup.text+='\r\n\r\n退订营销邮件：'+link;
    if(markup.html)markup.html=markup.html.replace('</body>', '<p style="font:12px sans-serif;text-align:center;color:#64748b"><a href="'+link+'">退订营销邮件</a></p></body>');
    await sendSmtp(profile,{name:campaign.name,sender:job.sender,recipients:[job.email],subject:campaign.subject,...markup,messageId:job.message_id,unsubscribeUrl:link});
}


export async function ownerTest(env,data){
  if(!feedbackConfigured(env)||!env.admin)throw new Error('test feedback not configured');
  const sender=String(data.sender||'').trim().toLowerCase();
  const domain=sender.split('@')[1];
  const profile=await loadProfile(env,domain);
  if(!profile.sender||profile.sender.toLowerCase()!==sender)throw new Error('fixed sender required');
  const {target,campaign}=await reserveOwnerTest(env.db,data,env.admin,sender);
  try{await deliver(env,target,campaign);}
  catch{await markUncertain(env.db,target);return {accepted:false,uncertain:true};}
  await accepted(env.db,target);
  return {accepted:true,id:campaign.id};
}
