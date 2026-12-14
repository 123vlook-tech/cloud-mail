import { useEffect, useRef, useState } from 'react';
import { Button } from '@heroui/react';
import SideDrawer from '@/components/SideDrawer';
import http from '@/lib/http';
import { notifySuccess } from '@/lib/notify';
import { useAppStore } from '@/store/app-store';

export type Profile = {
  domain: string;
  host: string;
  port: number;
  mode: 'tls' | 'starttls';
  sender: string;
};

const field = 'block w-full mt-1.5 rounded-xl border border-separator bg-background px-3 py-2.5 text-sm outline-accent';
const label = (domain: string) => domain === '*' ? '默认服务器' : '@' + domain;

export function profileName(profile: Profile) {
  return label(profile.domain) + ' · ' + profile.host + ':' + profile.port;
}

export async function getProfiles(): Promise<Profile[]> {
  return http.get('/smtp/profiles');
}

export function SmtpFields({ profile }: { profile?: Profile }) {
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

export default function SmtpSettings({ close, onChange }: {
  close: () => void;
  onChange?: (profiles: Profile[], selected?: string) => void;
}) {
  const domains = useAppStore(state => state.domainList);
  const [profiles, setProfiles] = useState<Profile[]>([]);
  const [domain, setDomain] = useState('*');
  const [busy, setBusy] = useState(true);
  const [revision, setRevision] = useState(0);
  const form = useRef<HTMLFormElement>(null);
  const saved = profiles.find(p => p.domain === domain);
  const choices = new Set(['*', ...domains.map(d => d.replace(/^@/, '').toLowerCase()), ...profiles.map(p => p.domain)]);

  useEffect(() => {
    getProfiles().then(setProfiles).catch(() => {}).finally(() => setBusy(false));
  }, []);

  async function action(kind: 'save' | 'test' | 'remove') {
    if (busy || !form.current) return;
    const values = Object.fromEntries(new FormData(form.current));
    const data = { ...values, domain, port: Number(values.port), host: String(values.host).trim() };
    const testSaved = kind === 'test' && saved && !values.password && !values.user &&
      saved.host === data.host && saved.port === data.port && saved.mode === values.mode;
    if (kind !== 'remove' && !testSaved && !form.current.reportValidity()) return;
    if (kind === 'remove' && !confirm('删除 ' + label(domain) + ' 的 SMTP 配置？')) return;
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
      onChange?.(list, kind === 'save' ? domain : undefined);
      notifySuccess(kind === 'remove' ? '已移除 SMTP 配置' : '已保存 SMTP 配置');
    } catch {
      // The shared HTTP client displays the service error.
    } finally {
      setBusy(false);
    }
  }

  return (
    <SideDrawer title="SMTP 发件服务器" open onOpenChange={open => !open && close()} footer={<>
      {saved && <Button variant="danger" isDisabled={busy} onPress={() => action('remove')}>移除</Button>}
      <Button variant="outline" isDisabled={busy} onPress={() => action('test')}>测试连接</Button>
      <Button isDisabled={busy} onPress={() => action('save')}>保存</Button>
    </>}>
      <div className="space-y-4 text-sm">
        <p className="text-muted">普通邮件和回复优先使用发件域名对应的服务器，未单独配置的域名使用默认服务器。群发时可另选。</p>
        <label className="block">适用范围
          <select className={field} value={domain} disabled={busy} onChange={e => setDomain(e.target.value)}>
            {[...choices].map(d => <option key={d} value={d}>{label(d)}{profiles.some(p => p.domain === d) ? ' · 已配置' : ''}</option>)}
          </select>
        </label>
        {saved && <p className="rounded-xl bg-surface-secondary p-3 break-all">
          当前使用 {saved.host}:{saved.port} · {saved.mode.toUpperCase()}。可直接测试连接。修改时请重新填写用户名和密码。
        </p>}
        <form key={domain + ':' + revision + ':' + (saved?.host || '')} ref={form} autoComplete="off" onSubmit={e => e.preventDefault()}>
          <fieldset className="space-y-4 [&_label]:block" disabled={busy}>
            <SmtpFields profile={saved} />
            <label>固定发件邮箱（可选）
              <input className={field} name="sender" type="email" defaultValue={saved?.sender} placeholder="留空使用原发件地址" />
            </label>
            <p className="text-xs text-muted">服务商要求固定发件地址时填写。普通邮件会将回复地址设为原邮箱。凭据加密保存，测试连接不会发信。</p>
          </fieldset>
        </form>
      </div>
    </SideDrawer>
  );
}
