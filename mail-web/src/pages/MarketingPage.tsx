import { useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { Button } from '@heroui/react';
import SmtpSettings, { getProfiles, profileName, SmtpFields, type Profile } from '@/components/SmtpSettings';
import WorkspaceLayout from '@/components/WorkspaceLayout';
import http from '@/lib/http';

const split = (text: string) => text.toLowerCase().split(/[\s,，;；]+/).filter(Boolean);
const valid = (address: string) =>
  address.length <= 254 && /^[a-z0-9._%+-]+@([a-z0-9-]+\.)+[a-z]{2,}$/.test(address);

const panel = 'rounded-2xl border border-separator bg-surface p-5 space-y-4';
const field = 'block w-full mt-1.5 rounded-xl border border-separator bg-background px-3 py-2.5 text-sm outline-accent';
const heading = 'text-base font-semibold';

export default function MarketingPage() {
  const { t } = useTranslation();
  const form = useRef<HTMLFormElement>(null);
  const active = useRef<AbortController | null>(null);
  const submitted = useRef(new Set<string>());
  const [people, setPeople] = useState('');
  const [excluded, setExcluded] = useState('');
  const [confirmed, setConfirmed] = useState(false);
  const [sample, setSample] = useState('');
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('尚未发送');
  const [profiles, setProfiles] = useState<Profile[]>([]);
  const [profile, setProfile] = useState('');
  const [search, setSearch] = useSearchParams();
  const managing = search.get('smtp') === '1';
  function setManaging(open: boolean) {
    const params = new URLSearchParams(search);
    if (open) params.set('smtp', '1');
    else params.delete('smtp');
    setSearch(params, { replace: true });
  }
  const [loading, setLoading] = useState(true);
  const saved = profiles.find(p => p.domain === profile);
  function refresh(list: Profile[], selected?: string) {
    setProfiles(list);
    setProfile(key => selected || (list.some(p => p.domain === key) ? key : list.find(p => p.domain === '*')?.domain || ''));
  }
  useEffect(() => {
    getProfiles().then(refresh).catch(() => {}).finally(() => setLoading(false));
  }, []);
  const addresses = split(people);
  const unique = [...new Set(addresses)];
  const blocked = new Set(split(excluded));
  const usable = unique.filter(valid);
  const pending = usable.filter(x => !blocked.has(x) && !submitted.current.has(x));

  useEffect(() => () => active.current?.abort(), []);

  async function run(test: boolean) {
    if (loading || active.current || !form.current?.reportValidity()) return;
    const values = Object.fromEntries(new FormData(form.current));
    const list = test ? [sample.trim().toLowerCase()] : pending;
    if (!list.length || !list.every(valid)) return setStatus(test ? '请填写有效的测试邮箱' : '没有待发地址');
    if (!test && !confirmed) return setStatus('请核对订阅授权和排除名单');
    const target = test ? list[0] : list.length + ' 位订阅者';
    if (!window.confirm('通过 ' + (saved?.host || values.host) + ' 从 ' + values.sender + ' 发送「' + values.subject + '」给 ' + target + '？')) return;

    const controller = new AbortController();
    active.current = controller;
    setBusy(true);
    let done = 0;
    try {
      for (const to of list) {
        if (controller.signal.aborted) break;
        setStatus('正在提交 ' + (done + 1) + ' / ' + list.length);
        const response = await http.post('/marketing/send', { ...values, ...(saved ? {} : { port: Number(values.port) }), to });
        if (!response?.accepted) throw new Error('未确认 SMTP 接受，请查看 SMTP 服务商日志');
        done++;
        if (!test) submitted.current.add(to);
        setStatus('SMTP 已接受 ' + done + ' / ' + list.length);
        if (!controller.signal.aborted && done < list.length) {
          await new Promise<void>(resolve => {
            const finish = () => {
              clearTimeout(timer);
              controller.signal.removeEventListener('abort', finish);
              resolve();
            };
            const timer = window.setTimeout(finish, Number(values.delay) * 1000);
            controller.signal.addEventListener('abort', finish);
          });
        }
      }
      if (controller.signal.aborted) setStatus('已停止，已提交 ' + done + ' / ' + list.length);
    } catch (error: any) {
      const reason = error?.isAxiosError ? '请先检查 SMTP 服务商日志再重试' : error.message;
      setStatus('已提交 ' + done + ' 封，在 ' + list[done] + ' 暂停。' + reason);
    } finally {
      active.current = null;
      setBusy(false);
    }
  }

  return (
    <WorkspaceLayout title={t('marketing')}>
      <div className="mx-auto max-w-5xl space-y-4 text-sm">
        <p className="text-muted">通过选定的 SMTP 服务逐封投递，收件人互不可见。请保持页面打开，离开将停止后续投递，刷新会清空已提交记录。</p>
        <form ref={form} autoComplete="off" onSubmit={event => event.preventDefault()}>
          <fieldset disabled={busy || loading} className="grid min-w-0 gap-4 xl:grid-cols-[2fr_3fr] [&_label]:block">
            <section className={panel}>
              <div className="flex items-center justify-between">
                <h2 className={heading}>01　发件服务器</h2>
                <Button type="button" variant="outline" size="sm" isDisabled={busy || loading} onPress={() => setManaging(true)}>管理 SMTP</Button>
              </div>
              <label>选择 SMTP
                <select className={field} name="profile" value={profile} onChange={e => setProfile(e.target.value)}>
                  {profiles.map(p => <option key={p.domain} value={p.domain}>{profileName(p)}</option>)}
                  <option value="">临时填写（不保存）</option>
                </select>
              </label>
              {saved ? <p className="break-all rounded-xl bg-surface-secondary p-3">
                {saved.host}:{saved.port} · {saved.mode.toUpperCase()} · 已保存凭据
              </p> : <SmtpFields />}
              <hr className="border-separator" />
              <h2 className={heading}>02　发件人</h2>
              <label>发件名称<input className={field} name="name" maxLength={100} placeholder="品牌或公司名称" /></label>
              <label>发件邮箱<input className={field} key={saved?.sender || "sender"} name="sender" defaultValue={saved?.sender} readOnly={!!saved?.sender} type="email" required placeholder="使用已验证的域名" /></label>
              <label>退订接收邮箱<input className={field} name="unsubscribe" type="email" required placeholder="填写有人处理的邮箱" /></label>
              <label>邮件页脚<input className={field} name="address" required maxLength={500} placeholder="公司名称和联系地址" /></label>
            </section>
            <section className={panel}>
              <h2 className={heading}>03　订阅名单</h2>
              <label>收件邮箱
                <textarea className={field} rows={4} value={people} placeholder="粘贴已订阅邮箱，换行、空格或逗号分隔"
                  onChange={event => { setPeople(event.target.value); setConfirmed(false); }} />
              </label>
              <details>
                <summary className="cursor-pointer text-accent">排除退订、投诉和退信地址</summary>
                <textarea className={field} rows={3} value={excluded} placeholder="每次发送前粘贴最新排除名单"
                  onChange={event => { setExcluded(event.target.value); setConfirmed(false); }} />
              </details>
              <p className="text-muted" aria-live="polite">待发 {pending.length} 人 · 重复 {addresses.length - unique.length} · 无效 {unique.length - usable.length} · 排除或已提交 {usable.length - pending.length}</p>
              <hr className="border-separator" />
              <h2 className={heading}>04　邮件内容</h2>
              <label>邮件主题<input className={field} name="subject" maxLength={200} required placeholder="输入邮件标题" /></label>
              <label>纯文本正文<textarea className={field} name="body" maxLength={50000} required rows={7} placeholder="系统会附加页脚和邮件退订方式。请手动处理退订请求。" /></label>
              <div className="grid grid-cols-[2fr_1fr] gap-3">
                <label>测试邮箱<input className={field} value={sample} onChange={event => setSample(event.target.value)} placeholder="先发送给自己" /></label>
                <label>间隔（秒）<input className={field} name="delay" type="number" min={1} max={3600} defaultValue={3} required /></label>
              </div>
              <label><input type="checkbox" checked={confirmed} onChange={event => setConfirmed(event.target.checked)} /> 名单已获同意，并已排除退订和投诉地址</label>
            </section>
          </fieldset>
        </form>
        <div className="sticky bottom-0 flex flex-wrap items-center gap-3 rounded-2xl border border-separator bg-surface p-4">
          <output className="min-w-40 flex-1 break-all">{status}</output>
          {busy ? <Button variant="danger" onPress={() => active.current?.abort()}>停止后续发送</Button> : <>
            <Button variant="secondary" onPress={() => run(true)}>发送测试</Button>
            <Button onPress={() => run(false)}>确认群发</Button>
          </>}
        </div>
      </div>
      {managing && !loading && <SmtpSettings close={() => setManaging(false)} onChange={refresh} />}
    </WorkspaceLayout>
  );
}
