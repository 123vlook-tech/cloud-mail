import { useEffect, useRef, useState } from 'react';
import { Button } from '@heroui/react';
import { FileSpreadsheet } from 'lucide-react';
import SideDrawer from '@/components/SideDrawer';
import { notifyError, notifySuccess } from '@/lib/notify';
import { split, type EmailColumn } from './addresses';

export default function RecipientImport({ people, onChange, busy, setReading }: {
  people: string; onChange: (value: string) => void; busy: boolean; setReading: (value: boolean) => void;
}) {
  const fileInput = useRef<HTMLInputElement>(null);
  const cancel = useRef<() => void>(undefined);
  const [columns, setColumns] = useState<EmailColumn[]>([]);
  const [index, setIndex] = useState(0);
  const [filename, setFilename] = useState('');
  useEffect(() => () => cancel.current?.(), []);

  function load(file: File) {
    if (!/\.(xls|xlsx|csv)$/i.test(file.name)) return notifyError('请选择 XLS、XLSX 或 CSV 文件');
    if (file.size > 10 * 1024 * 1024) return notifyError('单个文件不能超过 10 MB');
    const worker = new Worker(new URL('./recipients.worker.ts', import.meta.url), { type: 'module' });
    setReading(true);
    const finish = () => {
      clearTimeout(timer);
      worker.terminate();
      setReading(false);
    };
    const timer = window.setTimeout(() => {
      finish();
      notifyError('读取超时，请拆分表格后重试');
    }, 20000);
    cancel.current = finish;
    worker.onerror = () => { finish(); notifyError('表格读取失败，请检查文件后重试'); };
    worker.onmessage = ({ data }) => {
      finish();
      if (data.error || !data.columns.length) return notifyError(data.error || '未找到有效邮箱，请检查表格内容');
      setIndex(0);
      setFilename(file.name);
      setColumns(data.columns);
    };
    worker.postMessage(file);
  }

  const column = columns[index];
  const existing = column ? new Set(split(people)) : null;
  const added = column ? [...new Set(column.addresses)].filter(email => !existing.has(email)) : [];
  function append() {
    onChange([people.trim(), ...added].filter(Boolean).join('\n'));
    setColumns([]);
    notifySuccess('已追加 ' + added.length + ' 个邮箱');
  }
  return (
    <>
      <input type="file" hidden ref={fileInput} accept=".xls,.xlsx,.csv" aria-label="选择收件名单" onChange={e => {
        const file = e.target.files?.[0];
        e.target.value = '';
        if (file) load(file);
      }} />
      <Button type="button" size="sm" variant="outline" isDisabled={busy} onPress={() => fileInput.current?.click()}>
        <FileSpreadsheet className="size-4" />导入名单
      </Button>
      {column && <SideDrawer open title="导入收件邮箱" onOpenChange={open => !open && setColumns([])}
        footer={<>
          <Button variant="outline" onPress={() => setColumns([])}>取消</Button>
          <Button isDisabled={!added.length || busy} onPress={append}>追加 {added.length} 个邮箱</Button>
        </>}>
        <div className="space-y-4 text-sm">
          <p className="break-all text-muted">{filename}</p>
          <label className="block">工作表和邮箱列
            <select className="mt-2 w-full rounded-xl border border-separator bg-background p-3" value={index} onChange={e => setIndex(Number(e.target.value))}>
              {columns.map((group, i) => <option key={i} value={i}>{group.label}（{group.addresses.length}）</option>)}
            </select>
          </label>
          <p>识别 {column.addresses.length} 个 · 重复 {column.addresses.length - added.length} 个 · 无效 {column.invalid} 个</p>
          <div className="space-y-1 break-all rounded-xl bg-surface-secondary p-4">
            {added.slice(0, 10).map(item => <p key={item}>{item}</p>)}
            {added.length > 10 && <p>仅展示前 10 个邮箱</p>}
            {!added.length && <p>这些地址已在名单中</p>}
          </div>
          <p className="text-muted">仅追加所选列中的新地址。发送前会再次排除退订、投诉和已提交的地址。</p>
        </div>
      </SideDrawer>}
    </>
  );
}
