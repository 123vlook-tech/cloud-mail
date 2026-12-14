import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '@heroui/react';
import { useAppStore } from '@/store/app-store';
import WorkspaceLayout from '@/components/WorkspaceLayout';
import http from '@/lib/http';

import CampaignEditor from '@/components/campaign/CampaignEditor';
import RecipientImport from '@/components/campaign/RecipientImport';
import { split, valid } from '@/components/campaign/addresses';

const panel = 'min-w-0 rounded-2xl border border-separator bg-surface p-5 space-y-4';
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
  const [reading, setReading] = useState(false);
  const [editing, setEditing] = useState(false);
  const [status, setStatus] = useState('尚未发送');
  const account = useAppStore(state => state.currentAccount?.email || '');
  const [senders, setSenders] = useState<{ domain: string; sender: string }[]>([]);
  const [sender, setSender] = useState('');
  const [loading, setLoading] = useState(true);
  const route = senders.find(item => item.domain === sender.split('@')[1]?.toLowerCase());
  const actualSender = route?.sender || sender;

  useEffect(() => {
    http.get('/marketing/senders').then((list: typeof senders) => {
      setSenders(list);
      const current = list.find(item => item.domain === account.split('@')[1]?.toLowerCase());
      const fixed = list.length === 1 ? list[0].sender : '';
      const initial = current ? account : fixed && fixed.split('@')[1]?.toLowerCase() === list[0].domain ? fixed : '';
      setSender(previous => previous || initial);
    }).catch(() => {}).finally(() => setLoading(false));
  }, [account]);

  const disabled = busy || loading || reading || editing;
  const addresses = useMemo(() => split(people), [people]);
  const unique = useMemo(() => [...new Set(addresses)], [addresses]);
  const blocked = useMemo(() => new Set(split(excluded)), [excluded]);
  const usable = useMemo(() => unique.filter(valid), [unique]);
  const pending = usable.filter(x => !blocked.has(x) && !submitted.current.has(x));

  useEffect(() => () => active.current?.abort(), []);

  async function run(test: boolean) {
    if (disabled || active.current || !form.current?.reportValidity()) return;
    if (!route) return setStatus('该发件域名未配置，请先在左侧「SMTP 服务器」中添加。');
    const values = Object.fromEntries(new FormData(form.current));
    const list = test ? [sample.trim().toLowerCase()] : pending;
    if (!list.length || !list.every(valid)) return setStatus(test ? '请填写有效的测试邮箱' : '没有待发地址');
    if (!test && !confirmed) return setStatus('请核对订阅授权和排除名单');
    const target = test ? list[0] : list.length + ' 位订阅者';
    if (!window.confirm('从 ' + actualSender + ' 发送「' + values.subject + '」给 ' + target + '？')) return;

    const controller = new AbortController();
    active.current = controller;
    setBusy(true);
    let done = 0;
    try {
      for (const to of list) {
        if (controller.signal.aborted) break;
        setStatus('正在提交 ' + (done + 1) + ' / ' + list.length);
        const response = await http.post('/marketing/send', { ...values, expectedSender: actualSender, to });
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
        <p className="text-muted">邮件逐封发送，收件人互不可见。请保持页面打开，离开将停止后续投递，刷新会清空已提交记录。</p>
        <form ref={form} autoComplete="off" onSubmit={event => event.preventDefault()}>
          <fieldset disabled={disabled} className="grid min-w-0 gap-4 lg:grid-cols-2 [&_label]:block">
            <section className={panel}>
              <h2 className={heading}>01　发件人</h2>
              <label>发件名称（选填）<input className={field} name="name" maxLength={100} placeholder="品牌或公司名称" /></label>
              <label>发件邮箱（必填）<input className={field} name="sender" value={sender} onChange={e => setSender(e.target.value)}
                type="email" required placeholder="使用已配置的发件域名" /></label>
              {!loading && (!senders.length || (valid(sender) && !route)) && (
                <p className="text-sm text-danger">请先在左侧「SMTP 服务器」中添加{senders.length ? '该' : ''}发件域名。</p>
              )}
              {actualSender !== sender && <p className="break-all text-muted">实际发件邮箱为 {actualSender}</p>}
              <label>邮件页脚（选填）<input className={field} name="address" maxLength={500} placeholder="公司名称和联系地址" /></label>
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
              <p className="text-muted" aria-live="polite">待发 {pending.length} 人 · 重复 {addresses.length - unique.length} · 无效 {unique.length - usable.length} · 排除或已提交 {usable.length - pending.length}</p>
            </section>
            <section className={panel}>
              <CampaignEditor sender={actualSender} disabled={disabled} lock={setEditing} />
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
            <Button isDisabled={disabled} variant="secondary" onPress={() => run(true)}>发送测试</Button>
            <Button isDisabled={disabled} onPress={() => run(false)}>确认群发</Button>
          </>}
        </div>
      </div>
    </WorkspaceLayout>
  );
}
