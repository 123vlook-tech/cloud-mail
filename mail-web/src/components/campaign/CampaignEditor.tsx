import { useEffect, useRef, useState } from 'react';
import { Button } from '@heroui/react';
import { Eye, FileUp, Save, Trash2 } from 'lucide-react';
import SideDrawer from '@/components/SideDrawer';
import http from '@/lib/http';
import { notifyError, notifySuccess } from '@/lib/notify';
import { empty, examples, importTemplate, type Format, type Template, type TemplateInfo } from './templates';

const field = 'block w-full min-w-0 rounded-xl border border-separator bg-background px-3 py-2.5 text-sm outline-accent';
const path = '/marketing/templates';
type Preview = { text: string; html?: string; from: string };

export default function CampaignEditor({ sender, disabled, lock }: {
  sender: string; disabled: boolean; lock: (value: boolean) => void;
}) {
  const [templates, setTemplates] = useState<TemplateInfo[]>([]);
  const [draft, setDraft] = useState(empty);
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [title, setTitle] = useState('');
  const [preview, setPreview] = useState<Preview | null>(null);
  const [images, setImages] = useState(false);
  const [mobile, setMobile] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const saved = templates.find(item => item.id === draft.id);
  const change = (patch: Partial<Template>) => {
    setDraft(current => ({ ...current, ...patch }));
    setDirty(true);
  };
  useEffect(() => {
    http.get(path).then(setTemplates).catch(() => {});
  }, []);

  async function apply(id: string, file?: File) {
    if (dirty && (draft.body || draft.subject) && !confirm('替换当前主题和正文？未保存的修改将丢失。')) return;
    lock(true);
    try {
      const next = file ? await importTemplate(file) : !id ? empty :
        examples.find(item => item.id === id) || await http.get(path + '/' + id);
      setDraft(next);
      setDirty(!!file);
      if (file) notifySuccess('已导入模板，可预览或保存到模板库');
    } catch (err) {
      if (file) notifyError(err instanceof SyntaxError ? 'JSON 格式有误' : (err as Error).message);
    } finally {
      lock(false);
    }
  }

  async function save(update: boolean) {
    if (!title.trim()) return notifyError('请填写模板名称');
    lock(true);
    const data = { name: title.trim(), subject: draft.subject, body: draft.body, format: draft.format };
    try {
      const item = update ? await http.put(path + '/' + saved.id, data) : await http.post(path, data);
      setTemplates(current => [item, ...current.filter(t => t.id !== item.id)]);
      setDraft({ ...draft, ...item });
      setDirty(false);
      setSaving(false);
      notifySuccess('模板已保存');
    } catch {
      // HTTP errors are displayed by the shared client.
    } finally {
      lock(false);
    }
  }

  async function remove() {
    if (!saved || !confirm('删除模板「' + saved.name + '」？当前编辑内容会保留。')) return;
    lock(true);
    try {
      await http.delete(path + '/' + saved.id);
      setTemplates(items => items.filter(item => item.id !== saved.id));
      change({ id: '' });
      notifySuccess('已删除模板');
    } catch {
      // The template stays selected if deletion fails.
    } finally {
      lock(false);
    }
  }

  async function showPreview() {
    const form = new FormData(input.current.form);
    lock(true);
    try {
      const data = await http.post('/marketing/preview', {
        subject: draft.subject, body: draft.body, format: draft.format, address: form.get('address'),
      });
      const name = String(form.get('name') || '').trim();
      setImages(false);
      setPreview({ ...data, from: [name, sender].filter(Boolean).join(' · ') });
    } catch {
      // Validation errors are displayed by the shared client.
    } finally {
      lock(false);
    }
  }

  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-base font-semibold">03　邮件内容</h2>
        <Button type="button" size="sm" variant="outline" isDisabled={disabled} onPress={showPreview}>
          <Eye className="size-4" />预览邮件
        </Button>
      </div>
      <div className="space-y-2 rounded-xl bg-surface-secondary p-3">
        <div className="flex flex-wrap items-center gap-2">
          <select className={field + ' flex-1 basis-36'} aria-label="选择邮件模板" value={draft.id} onChange={e => apply(e.target.value)}>
            <option value="">选择模板或自行编写</option>
            {templates.length > 0 && <optgroup label="我的模板">
              {templates.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
            </optgroup>}
            <optgroup label="示例模板">
              {examples.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
            </optgroup>
          </select>
          <input hidden ref={input} type="file" accept=".txt,.html,.htm,.json" aria-label="选择模板文件" onChange={e => {
            const file = e.target.files?.[0];
            e.target.value = '';
            if (file) apply('', file);
          }} />
          <Button type="button" variant="outline" size="sm" isDisabled={disabled} onPress={() => input.current?.click()}>
            <FileUp className="size-4" />导入模板
          </Button>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <span className="mr-auto text-xs text-muted">支持 HTML、TXT、JSON</span>
          <Button type="button" size="sm" variant="ghost" isDisabled={disabled} onPress={() => {
            if (!draft.body.trim()) return notifyError('请先填写正文或导入模板');
            setTitle((draft.name || draft.subject).slice(0, 80));
            setSaving(true);
          }}><Save className="size-4" />保存模板</Button>
          {saved && <Button type="button" size="sm" variant="ghost" isDisabled={disabled} onPress={remove}>
            <Trash2 className="size-4" />删除
          </Button>}
        </div>
      </div>
      <label>邮件主题<input className={field + ' mt-1.5'} name="subject" maxLength={200} required value={draft.subject}
        onChange={e => change({ subject: e.target.value })} placeholder="输入邮件标题" /></label>
      <div className="space-y-2">
        <div className="flex items-center justify-between gap-2">
          <label htmlFor="campaign-body">{draft.format === 'html' ? 'HTML 源码' : '纯文本正文'}</label>
          <select name="format" aria-label="正文格式" className="rounded-lg border border-separator bg-background px-2 py-1 text-xs"
            value={draft.format} onChange={e => change({ format: e.target.value as Format })}>
            <option value="text">纯文本</option><option value="html">HTML</option>
          </select>
        </div>
        <textarea className={field + (draft.format === 'html' ? ' font-mono' : '')} id="campaign-body" name="body" maxLength={50000}
          required rows={9} placeholder={draft.format === 'html' ? '粘贴 HTML 邮件源码' : '输入邮件正文'} value={draft.body}
          onChange={e => change({ body: e.target.value })} />
      </div>
      {saving && <SideDrawer title="保存邮件模板" open onOpenChange={setSaving} footer={<>
        {saved && <Button variant="outline" isDisabled={disabled} onPress={() => save(false)}>另存为新模板</Button>}
        <Button isDisabled={disabled} onPress={() => save(!!saved)}>{saved ? '更新模板' : '保存'}</Button>
      </>}>
        <div className="space-y-3 text-sm">
          <label>模板名称<input className={field + ' mt-2'} value={title} maxLength={80} onChange={e => setTitle(e.target.value)} /></label>
          <p className="text-muted">只保存主题、正文和格式。收件名单、发件人和页脚不会写入模板。</p>
        </div>
      </SideDrawer>}
      {preview && <SideDrawer title="预览邮件" widthClass="sm:max-w-[780px]" open onOpenChange={open => !open && setPreview(null)}>
        <div className="space-y-4 break-words">
          <h3 className="text-xl font-semibold">{draft.subject || '（无主题）'}</h3>
          <p className="text-sm text-muted">发件人　{preview.from || '尚未填写'}</p>
          <div className="flex flex-wrap items-center gap-3">
            <Button size="sm" variant="outline" onPress={() => setMobile(!mobile)}>{mobile ? '切换桌面预览' : '切换手机预览'}</Button>
            {preview.html && <label className="text-sm"><input type="checkbox" checked={images} onChange={e => setImages(e.target.checked)} /> 加载外部图片</label>}
          </div>
          <div className={'mx-auto overflow-hidden rounded-xl border border-separator bg-white text-black ' + (mobile ? 'max-w-[375px]' : '')}>
            {preview.html ? <iframe title="HTML 邮件预览" sandbox="" referrerPolicy="no-referrer" className="block h-[60vh] w-full"
              srcDoc={`<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data: ${images ? 'https:' : ''}; base-uri 'none'; form-action 'none'"><meta name="referrer" content="no-referrer"><style>a{pointer-events:none!important}</style>` + preview.html} /> :
              <div className="whitespace-pre-wrap break-words p-5 text-sm leading-7">{preview.text}</div>}
          </div>
        </div>
      </SideDrawer>}
    </>
  );
}
