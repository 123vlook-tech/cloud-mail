import { useEffect, useRef, useState } from 'react';
import { Button } from '@heroui/react';
import { Plus, Server } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import WorkspaceLayout from '@/components/WorkspaceLayout';
import http from '@/lib/http';
import { notifySuccess, notifyWarning } from '@/lib/notify';
import { useAppStore } from '@/store/app-store';

type Profile = {
  domain: string;
  host: string;
  port: number;
  mode: 'tls' | 'starttls';
  sender: string;
};

const field = 'block w-full mt-1.5 rounded-xl border border-separator bg-background px-3 py-2.5 text-sm outline-accent';

function SmtpFields({ profile }: { profile?: Profile }) {
  const [port, setPort] = useState(String(profile?.port || 587));
  return (
    <>
      <label>SMTP 服务器
        <input className={field} name="host" required defaultValue={profile?.host} placeholder="smtp.example.com" />
      </label>
      <div className="grid grid-cols-2 gap-3">
        <label>加密方式
          <select className={field} name="mode" defaultValue={profile?.mode || 'starttls'}
            onChange={e => setPort(e.target.value === 'tls' ? '465' : '587')}>
            <option value="starttls">STARTTLS</option>
            <option value="tls">SSL / TLS</option>
          </select>
        </label>
        <label>端口
          <input className={field} name="port" type="number" value={port} min="1" max="65535"
            onChange={e => setPort(e.target.value)} required />
        </label>
      </div>
      <p className="text-xs text-muted">常用端口为 587、465 或 2525，可自行修改。Cloudflare 禁用出站端口 25，请使用直连主机名。</p>
      <label>SMTP 用户名
        <input className={field} name="user" required autoComplete="off" placeholder="发信服务商提供的用户名" />
      </label>
      <label>SMTP 密码或授权码
        <input className={field} name="password" type="password" autoComplete="new-password" required placeholder="请输入密码或授权码" />
      </label>
    </>
  );
}

export default function SmtpPage() {
  const { t } = useTranslation();
  const domains = useAppStore(state => state.domainList);
  const [profiles, setProfiles] = useState<Profile[]>([]);
  const [selected, setSelected] = useState('');
  const [busy, setBusy] = useState(true);
  const [revision, setRevision] = useState(0);
  const form = useRef<HTMLFormElement>(null);
  const saved = profiles.find(p => p.domain === selected);

  useEffect(() => {
    http.get('/smtp/profiles').then((list: Profile[]) => {
      setProfiles(list);
      setSelected(list[0]?.domain || '');
    }).catch(() => {}).finally(() => setBusy(false));
  }, []);

  async function action(kind: 'save' | 'test' | 'remove') {
    if (busy || !form.current) return;
    const values = Object.fromEntries(new FormData(form.current));
    const domain = String(values.domain).trim().toLowerCase();
    if (!saved && profiles.some(p => p.domain === domain)) {
      notifyWarning('该域名已配置，请在服务器列表中选择后编辑');
      return;
    }
    const data = { ...values, domain, port: Number(values.port), host: String(values.host).trim() };
    const testSaved = kind === 'test' && saved && !values.password && !values.user &&
      saved.host === data.host && saved.port === data.port && saved.mode === values.mode;
    if (kind !== 'remove' && !testSaved && !form.current.reportValidity()) return;
    if (kind === 'remove' && !confirm('删除 ' + domain + ' 的 SMTP 配置？')) return;
    setBusy(true);
    try {
      if (kind === 'test') {
        await http.post('/smtp/test', testSaved ? { profile: domain } : data);
        notifySuccess('SMTP 连接和认证成功，未发送邮件');
        return;
      }
      const list: Profile[] = kind === 'remove'
        ? await http.delete('/smtp/profiles', { params: { domain } })
        : await http.put('/smtp/profiles', data);
      setProfiles(list);
      setRevision(n => n + 1);
      setSelected(kind === 'save' ? domain : list[0]?.domain || '');
      notifySuccess(kind === 'remove' ? '已移除 SMTP 配置' : '已保存 SMTP 配置');
    } catch {
      // The shared HTTP client displays the service error.
    } finally {
      setBusy(false);
    }
  }

  return (
    <WorkspaceLayout title={t('smtpServer')}>
      <div className="mx-auto max-w-5xl space-y-5 text-sm">
        <p className="text-muted">普通邮件、回复和群发都会按发件邮箱的域名自动匹配服务器。未配置的域名无法外发。</p>
        <div className="grid items-start gap-5 lg:grid-cols-[minmax(0,1fr)_minmax(0,2fr)]">
          <section className="space-y-3 rounded-2xl border border-separator bg-surface p-4">
            <h2 className="font-semibold">已配置域名 · {profiles.length}</h2>
            {profiles.map(p => (
              <button key={p.domain} disabled={busy} aria-pressed={selected === p.domain}
                className="flex w-full items-center gap-3 rounded-xl p-3 text-left hover:bg-surface-secondary aria-pressed:bg-accent/10 aria-pressed:text-accent"
                onClick={() => setSelected(p.domain)}>
                <Server className="size-5 shrink-0" />
                <span className="min-w-0 break-all">
                  <strong className="block">{p.domain}</strong>
                  <span className="text-xs text-muted">{p.host}:{p.port}</span>
                </span>
              </button>
            ))}
            {!profiles.length && <p className="text-muted">{busy ? '正在加载…' : '保存后可在这里查看和编辑服务器。'}</p>}
            {profiles.length > 0 && <Button className="w-full" variant="outline" isDisabled={busy} onPress={() => setSelected('')}>
              <Plus className="size-4" />添加服务器
            </Button>}
          </section>
          <section className="min-w-0 space-y-4 rounded-2xl border border-separator bg-surface p-5">
            <h2 className="text-base font-semibold">{saved ? '编辑服务器' : '添加服务器'}</h2>
            {saved && <p className="rounded-xl bg-surface-secondary p-3 text-muted">
              凭据已加密保存，可直接测试连接。修改配置时请重新填写用户名和密码。
            </p>}
            <form key={selected + ':' + revision} ref={form} autoComplete="off" onSubmit={e => e.preventDefault()}>
              <fieldset className="min-w-0 space-y-4 [&_label]:block" disabled={busy}>
                <label>发件域名
                  <input className={field} name="domain" required list="mail-domains" readOnly={!!saved}
                    defaultValue={saved?.domain} placeholder="例如 example.com，填写发件邮箱 @ 后面的部分" />
                  <datalist id="mail-domains">
                    {domains.map(d => <option key={d} value={d.replace(/^@/, '')} />)}
                  </datalist>
                </label>
                <SmtpFields profile={saved} />
                <label>固定发件邮箱（可选）
                  <input className={field} name="sender" type="email" defaultValue={saved?.sender} placeholder="留空使用原发件地址" />
                </label>
                <p className="text-xs text-muted">服务商要求固定发件地址时填写。普通邮件会将回复地址设为原邮箱。测试连接只验证登录，不会发信。</p>
              </fieldset>
            </form>
            <div className="flex flex-wrap items-center justify-end gap-2 border-t border-separator pt-4">
              {saved && <Button className="mr-auto" variant="danger" isDisabled={busy} onPress={() => action('remove')}>移除</Button>}
              <Button variant="outline" isDisabled={busy} onPress={() => action('test')}>测试连接</Button>
              <Button isDisabled={busy} onPress={() => action('save')}>保存</Button>
            </div>
          </section>
        </div>
      </div>
    </WorkspaceLayout>
  );
}
