import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '@heroui/react';
import { useAppStore } from '@/store/app-store';
import WorkspaceLayout from '@/components/WorkspaceLayout';
import http from '@/lib/http';

import CampaignEditor from '@/components/campaign/CampaignEditor';
import RecipientImport from '@/components/campaign/RecipientImport';
import { split, valid } from '@/components/campaign/addresses';
import { RUNNING_REFRESH_MS, shouldAutoRefreshQueue } from '@/components/campaign/queue-refresh';

const panel = 'min-w-0 rounded-2xl border border-separator bg-surface p-5 space-y-4';
const field = 'block w-full mt-1.5 rounded-xl border border-separator bg-background px-3 py-2.5 text-sm outline-accent';
const heading = 'text-base font-semibold';

export default function MarketingPage() {
  const { t } = useTranslation();
  const form = useRef<HTMLFormElement>(null);
  const [queue, setQueue] = useState<any>(null);
  const [queueStale, setQueueStale] = useState(true);
  const [activeCampaignId, setActiveCampaignId] = useState("");
  const [clock, setClock] = useState(Date.now());
  const [selectedSenders, setSelectedSenders] = useState<string[]>([]);
  const [usage, setUsage] = useState('');
  const [verified, setVerified] = useState(false);
  const [previousCompleted, setPreviousCompleted] = useState('');
  const [noPrevious, setNoPrevious] = useState(false);
  const [globalSuppress, setGlobalSuppress] = useState('');
  const [globalReason,setGlobalReason] = useState('unsubscribe');
  // Manual refresh and post-action refresh stay immediate. Automatic refresh
  // is gated by visibility, request age and in-flight requests.
  const queueRequest = useRef({ id: 0, lastRequestAt: 0, inFlight: false });
  const refreshQueue = useCallback(async () => {
    const id = ++queueRequest.current.id;
    queueRequest.current.lastRequestAt = Date.now();
    queueRequest.current.inFlight = true;
    try {
      const data = await http.get('/marketing/queue', { noMsg: true });
      if (id === queueRequest.current.id) {
        setQueue(data); setQueueStale(false); setClock(Date.now());
      }
    } catch {
      if (id === queueRequest.current.id) setQueueStale(true);
    } finally {
      if (id === queueRequest.current.id) queueRequest.current.inFlight = false;
    }
  }, []);
  const autoRefreshQueue = useCallback(() => {
    if (shouldAutoRefreshQueue(document.visibilityState, queueRequest.current)) void refreshQueue();
  }, [refreshQueue]);
  const [people, setPeople] = useState('');
  const [excluded, setExcluded] = useState('');
  const [confirmed, setConfirmed] = useState(false);
  const [sample, setSample] = useState('');
  const [busy, setBusy] = useState(false);
  const [reading, setReading] = useState(false);
  const [editing, setEditing] = useState(false);
  const [status, setStatus] = useState('尚未发送');
  const account = useAppStore(state => state.currentAccount?.email || '');
  const [senders, setSenders] = useState<{ domain: string; sender: string }[]>([]);
  const [testSender, setTestSender] = useState('');
  const [loading, setLoading] = useState(true);
  const fixedSenders=senders.filter(item=>item.sender&&item.sender.split('@')[1]?.toLowerCase()===item.domain);
  const actualSender=selectedSenders.includes(testSender)?testSender:(selectedSenders[0]??'');
  const route=fixedSenders.find(item=>item.sender===actualSender);

  useEffect(() => {
    http.get('/marketing/senders').then((list: typeof senders) => {
      setSenders(list);
      setSelectedSenders(list.filter(item=>item.sender&&item.sender.split('@')[1]?.toLowerCase()===item.domain).map(item=>item.sender));
    }).catch(() => {}).finally(() => setLoading(false));
  }, [account]);

  const disabled = busy || loading || reading || editing;
  const addresses = useMemo(() => split(people), [people]);
  const unique = useMemo(() => [...new Set(addresses)], [addresses]);
  const blocked = useMemo(() => new Set(split(excluded)), [excluded]);
  const usable = useMemo(() => unique.filter(valid), [unique]);
  const pending = usable.filter(x => !blocked.has(x));

  useEffect(() => {
    void refreshQueue();
    window.addEventListener('focus', autoRefreshQueue);
    document.addEventListener('visibilitychange', autoRefreshQueue);
    return () => {
      window.removeEventListener('focus', autoRefreshQueue);
      document.removeEventListener('visibilitychange', autoRefreshQueue);
    };
  }, [refreshQueue, autoRefreshQueue]);
  useEffect(() => {const timer=window.setInterval(()=>setClock(Date.now()),1000);return ()=>window.clearInterval(timer);}, []);
  const jobs=(queue?.campaigns??[]).filter((job:any)=>['draft','ready','paused'].includes(job.state)&&Number(job.pending)>0);
  const activeJob=jobs.find((job:any)=>job.id===activeCampaignId)??(jobs.length===1?jobs[0]:null);
  const control=queue?.control;
  const nextStart=Number(control?.last_stop||0)+24*3600_000;
  const completeAt=control?.last_stop?new Date(nextStart).toLocaleString('zh-CN',{hour12:false}):null;
  const healthUntil=Number(control?.health_at||0)+10*60_000;
  const running=(queue?.campaigns??[]).some((job:any)=>job.state==='running');
  // Drafts and finished tasks do not poll. Even a running task only polls
  // in a visible tab; the actual dispatcher and its live checks are independent.
  useEffect(() => {
    if (!running) return;
    const timer = window.setInterval(autoRefreshQueue, RUNNING_REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [running, autoRefreshQueue]);
  const blockedReason=queueStale||!queue?'队列状态未核实，请刷新任务'
    :!queue.liveConfigured?'生产发送未启用；当前仅可保存草稿'
    :!activeJob?'请选择已保存的待发任务'
    :running?'已有发送轮次正在运行，请先暂停或等待完成'
    :(queue.campaigns??[]).some((job:any)=>Number(job.unresolved)>0)?'存在未确认投递，须先核对邮局记录'
    :control?.last_stop&&clock<nextStart?'发送间隔保护至 '+completeAt
    :!control?.feedback_ok||clock>=healthUntil?'请核对并保存10分钟内有效的邮局额度和反馈'
    :Number(control.provider_used)>=2500||Number(queue.lastHour)>=2500?'邮局或滚动额度不足，须保留业务邮件额度'
    :null;
  const canStart=!disabled&&!blockedReason&&!!activeJob;


  async function run(test: boolean) {
    if (disabled || !form.current?.reportValidity()) return;
    const values=Object.fromEntries(new FormData(form.current));
    if(test){
      if(!route || !valid(sample.trim().toLowerCase()))return setStatus('请填写管理员自有测试邮箱并选择发件人');
      if(queue?.feedbackConfigured&&(!usage.trim()||!Number.isInteger(Number(usage))||!window.confirm('只向管理员自己的邮箱发送一封真实测试信，验证签名反馈及退订。确认？')))return setStatus('请先填写并核对真实邮局近1小时发送量');
      setBusy(true);
      try{const response=queue?.feedbackConfigured?await http.post('/marketing/queue/test',{...values,sender:actualSender,providerUsed:Number(usage),confirm:true}):await http.post('/marketing/send',{...values,expectedSender:actualSender,to:sample.trim().toLowerCase()});
        await refreshQueue();
        setStatus(response?.accepted?'测试邮件已提交 SMTP':'测试邮件未确认');}
      catch(error:any){setStatus(error.message||'测试异常，请核查邮局记录');}
      finally{setBusy(false);}
      return;
    }
    if(!pending.length||!selectedSenders.length||!confirmed)return setStatus('请核对授权名单、排除名单及已配置的发件邮箱');
    if(!window.confirm('只保存 '+pending.length+' 位已授权联系人为草稿，不会发出邮件。继续？'))return;
    setBusy(true);
    try{
      const res=await http.post('/marketing/queue',{...values,consent:true,recipients:usable,excluded:split(excluded),senders:selectedSenders});
      setStatus('已保存持久化草稿：'+res.count+' 人。尚未发送。');await refreshQueue();
    }catch(error:any){setStatus(error.message||'入队失败，请核查任务列表，勿重复提交');}
    finally{setBusy(false);}
  }
  async function beginRound(id:string) {
    if(!queue?.liveConfigured||queueStale||!window.confirm('开始最多20封的小批次；发送前检查邮局额度与反馈，任何异常暂停。确认？'))return;
    try{await http.post('/marketing/queue/start',{id,limit:20,confirm:true});await refreshQueue();}
    catch(e:any){setStatus(e.message||'启动失败');}
  }
  async function updateCheckpoint(){
    if(!verified||!usage.trim()||!Number.isInteger(Number(usage)))return;
    if(!queue?.control?.last_stop&&!previousCompleted&&!noPrevious)return setStatus('请核实上一轮营销任务完成时间');
    const previousTaskAt=previousCompleted?new Date(previousCompleted).getTime():0;
    try{await http.post('/marketing/queue/checkpoint',{providerUsed:Number(usage),feedbackVerified:true,previousTaskAt});setVerified(false);await refreshQueue();}
    catch(e:any){setStatus(e.message||'核查状态保存失败');}
  }
  async function saveGlobalSuppression(){
    const emails=[...new Set(split(globalSuppress))].filter(valid);
    if(!emails.length||!window.confirm('将 '+emails.length+' 个地址加入所有营销任务的统一禁发名单？'))return;
    try{for(let i=0;i<emails.length;i+=100)await http.post('/marketing/queue/suppress',{reason:globalReason,emails:emails.slice(i,i+100)});setGlobalSuppress('');await refreshQueue();}
    catch(e:any){setStatus(e.message||'名单部分保存，请核查后继续');}
  }
  async function stopRound(){
    try{await http.post('/marketing/queue/pause',{});await refreshQueue();}
    catch(e:any){setStatus(e.message||'暂停失败');}
  }

  return (
    <WorkspaceLayout title={t('marketing')}>
      <div className="mx-auto max-w-5xl space-y-4 text-sm">
        <p className="text-muted">新任务默认保存为草稿，不立即发信。后台队列会记住提交状态；退订、退信、投诉和不确定的投递结果均会被拦截或暂停。</p>
        <form ref={form} autoComplete="off" onSubmit={event => event.preventDefault()}>
          <fieldset disabled={disabled} className="grid min-w-0 gap-4 lg:grid-cols-2 [&_label]:block">
            <section className={panel}>
              <h2 className={heading}>01　发件域名</h2>
              <input type="hidden" name="sender" value={actualSender}/><input type="hidden" name="name" value=""/><input type="hidden" name="address" value=""/>
              <p className="text-xs text-muted">从已配置的固定发件邮箱中选择，无需手动填写。</p>
              {!loading&&!fixedSenders.length&&<p className="text-sm text-danger">请先在「SMTP 服务器」中配置固定发件邮箱。</p>}
              <div className="space-y-2">{fixedSenders.map(x=><label className="break-all" key={x.domain}><input type="checkbox" checked={selectedSenders.includes(x.sender)} onChange={e=>setSelectedSenders(prev=>e.target.checked?[...prev,x.sender]:prev.filter(y=>y!==x.sender))}/> {x.sender}</label>)}</div>
              <hr className="border-separator" />
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className={heading}>02　订阅名单</h2>
                <RecipientImport busy={disabled} setReading={setReading} people={people}
                  onChange={value => { setPeople(value); setConfirmed(false); }} />
              </div>
              <p className="text-xs text-muted">{reading ? '正在读取表格…' : '支持 XLS、XLSX 和 CSV，单个文件最大 10 MB'}</p>
              <label>收件邮箱
                <textarea className={field} rows={4} value={people} placeholder="粘贴已订阅邮箱，换行、空格或逗号分隔"
                  onChange={event => { setPeople(event.target.value); setConfirmed(false); }} />
              </label>
              <details>
                <summary className="cursor-pointer text-accent">排除退订、投诉和退信地址</summary>
                <textarea className={field} rows={3} value={excluded} placeholder="每次发送前粘贴最新排除名单"
                  onChange={event => { setExcluded(event.target.value); setConfirmed(false); }} />
              </details>
              <p className="text-muted" aria-live="polite">待发 {pending.length} 人 · 重复 {addresses.length - unique.length} · 无效 {unique.length - usable.length} · 排除 {usable.length - pending.length}</p>
            </section>
            <section className={panel}>
              <CampaignEditor sender={actualSender} disabled={disabled} lock={setEditing} />
              <div className="grid grid-cols-1 gap-3">
                <label>测试发件邮箱<select className={field} value={actualSender} onChange={event=>setTestSender(event.target.value)} disabled={!selectedSenders.length}><option value="" disabled>先选择发件域名</option>{selectedSenders.map(email=><option value={email} key={email}>{email}</option>)}</select></label>
                <label>测试邮箱<input className={field} value={sample} onChange={event => setSample(event.target.value)} placeholder="管理员自己的邮箱" /></label>

              </div>
              <label><input type="checkbox" checked={confirmed} onChange={event => setConfirmed(event.target.checked)} /> 名单已获同意，并已排除退订和投诉地址</label>
            </section>
          </fieldset>
        </form>
        <section className={panel}>
          <h2 className={heading}>03　持久化任务与发送保护</h2>
          <p className="text-muted">每域名滚动24小时 QQ ≤ 1000，每家其他服务商 ≤ 500；所有域名滚动1小时 ≤ 2500；两轮任务间隔 ≥ 24小时。另预留业务邮件额度。未识别或自定义邮箱域统一合并限制。</p>
          <p className={queue?.liveConfigured?'text-success':'text-danger'}>{queue?.liveConfigured?'已配置生产发送保护':'正式发送未启用，草稿与本地测试模式'}</p>
          {queue?.feedbackConfigured&&<div className="space-y-2"><label className="block">邮局近1小时实际已发送量<input className={field} type="number" min={0} max={3000} value={usage} onChange={e=>setUsage(e.target.value)}/></label><label className="block"><input type="checkbox" checked={verified} onChange={e=>setVerified(e.target.checked)}/> 已核对真实邮局额度、反馈通道和统一退订名单</label>{!queue?.control?.last_stop&&<><label className="block">上一轮营销任务实际完成时间（本地时区）<input className={field} type="datetime-local" value={previousCompleted} onChange={e=>setPreviousCompleted(e.target.value)}/></label><label className="block"><input type="checkbox" checked={noPrevious} onChange={e=>setNoPrevious(e.target.checked)}/> 确认没有历史营销任务</label></>}<Button onPress={updateCheckpoint} isDisabled={!verified||!queue?.liveConfigured}>保存10分钟有效核查</Button></div>}
          {queue?.control?.reason&&<p className="text-muted">{queue.control.reason}</p>}
          <div className="rounded-xl border border-separator p-3 space-y-2"><p className="font-medium">滚动额度与禁发名单</p><p className="text-muted">近1小时四域名 {queue?.lastHour??0}/2500 · 统一禁发 {queue?.suppressedCount??0}</p>{queue?.usage?.map((u:any)=><p key={u.domain+u.provider} className="break-all">{u.domain}　{({qq:'QQ',gmail:'Google / Gmail',microsoft:'微软 / Outlook',netease:'网易 163 / 126',apple:'苹果 iCloud',proton:'Proton',yahoo_aol:'Yahoo / AOL',sina:'新浪',sohu:'搜狐',aliyun:'阿里云',mobile:'移动 139',telecom:'电信 189',unicom:'联通',zoho:'Zoho',gmx:'GMX / Mail.com',yandex:'Yandex',mailru:'Mail.ru',unknown:'未识别服务商（合并）'} as Record<string,string>)[u.provider]||u.provider} {u.attempts}/{u.category==='qq'?1000:500}</p>)}<details><summary className="cursor-pointer text-accent">导入全局退订、投诉和退信记录</summary><label className="block">原因<select className={field} value={globalReason} onChange={e=>setGlobalReason(e.target.value)}><option value="unsubscribe">退订</option><option value="complaint">投诉</option><option value="bounce">退信</option><option value="prior-contact">不再联系</option></select></label><textarea className={field} rows={3} value={globalSuppress} onChange={e=>setGlobalSuppress(e.target.value)} placeholder="已核实的禁发邮箱"/><Button variant="secondary" onPress={saveGlobalSuppression}>合并进统一禁发名单</Button></details></div>
          <div className="space-y-3">{queue?.campaigns?.map((job:any)=><div className="rounded-xl border border-separator p-3" key={job.id}><div className="font-semibold">{job.subject}</div><p className="text-muted">状态 {job.state} · 待发 {job.pending} · 已提交 {job.accepted} · 已送达 {job.delivered} · 退信 {job.failed} · 未核实 {job.unresolved} · 排除 {job.suppressed}</p>{job.last_reason&&<p className="text-danger">{job.last_reason}</p>}{queue.liveConfigured&&['draft','ready','paused'].includes(job.state)&&<Button size="sm" isDisabled={job.unresolved>0} onPress={()=>beginRound(job.id)}>启动20封试投轮次</Button>}{job.state==='running'&&<Button size="sm" variant="danger" onPress={stopRound}>暂停</Button>}</div>)}</div>
          <Button variant="secondary" onPress={refreshQueue}>刷新任务</Button>
          <Button variant="secondary" onPress={async()=>{try{const data=await http.get('/marketing/queue/callback');await navigator.clipboard.writeText(data.url);setStatus('已复制专用回调地址，仅在邮局管理后台使用');}catch{setStatus('无法复制回调地址');}}}>复制专用反馈回调地址</Button>
        </section>
        <div className="sticky bottom-0 flex flex-wrap items-center gap-3 rounded-2xl border border-separator bg-surface p-4">
          <output className="min-w-40 flex-1 break-all">{status}</output>
          <Button isDisabled={disabled} variant="secondary" onPress={() => run(true)}>发送自有测试</Button>
          <Button isDisabled={disabled} onPress={() => run(false)}>保存待审核任务</Button>
          {jobs.length>1&&<label className="min-w-0 max-w-full w-full sm:max-w-64">
            <span className="text-xs text-muted">选择发送任务</span>
            <select className={field} value={activeJob?.id??''} onChange={e=>setActiveCampaignId(e.target.value)} aria-label="选择发送任务">
              <option value="" disabled>请选择发送任务</option>
              {jobs.map((job:any)=><option key={job.id} value={job.id}>{job.subject}</option>)}
            </select>
          </label>}
          <Button isDisabled={!canStart} onPress={()=>{if(canStart&&activeJob)void beginRound(activeJob.id);}} aria-describedby="send-eligibility">发送</Button>
          <div id="send-eligibility" className="basis-full min-w-0 text-xs text-muted break-words" aria-live="polite">
            {activeJob&&<span className="font-medium">{activeJob.subject} · 待发 {Number(activeJob.pending).toLocaleString('zh-CN')} 封。 </span>}
            {blockedReason??'启动当前轮次（最多20封），仍受后台实时发送保护约束。'}
          </div>
        </div>
      </div>
    </WorkspaceLayout>
  );
}
