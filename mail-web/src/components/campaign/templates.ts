export type Format = 'text' | 'html';
export type TemplateInfo = { id: string; name: string; format: Format };
export type Template = TemplateInfo & { subject: string; body: string };

export const empty: Template = { id: '', name: '', format: 'text', subject: '', body: '' };
export const examples: Template[] = [
  {
    id: 'welcome', name: '欢迎订阅', format: 'text', subject: '欢迎订阅我们的邮件',
    body: '你好！\n\n感谢订阅。接下来，我们会定期与你分享产品更新和实用技巧。\n\n如果你有感兴趣的话题，欢迎直接回复这封邮件。'
  },
  {
    id: 'event', name: '活动邀请', format: 'text', subject: '邀请你参加我们的下一场活动',
    body: '你好！\n\n诚邀你参加本次活动。\n\n活动主题：[填写主题]\n活动时间：[填写时间和时区]\n报名链接：[填写链接]\n\n期待与你见面！'
  },
  {
    id: 'news', name: '产品更新', format: 'html', subject: '本月产品更新',
    body: '<div style="max-width:560px;margin:24px auto;padding:28px;background:#f1f6ff;color:#16243b;font:16px/1.7 Arial,sans-serif;border-radius:16px">\n  <p style="color:#1762c4;font-size:13px">更新简报</p>\n  <h1 style="font-size:26px">本月新功能</h1>\n  <p>你好！本月我们带来了两项更新。</p>\n  <ul><li>[新功能及使用方法]</li><li>[其他改进]</li></ul>\n  <p>欢迎回复这封邮件，告诉我们你的使用体验。</p>\n</div>'
  },
];

export async function importTemplate(file: File): Promise<Template> {
  if (file.size > 320000) throw new Error('文件过大，请导入 320 KB 以内的模板');
  const source = (await file.text()).replace(/^\uFEFF/, '');
  const ext = file.name.split('.').pop()?.toLowerCase();
  const name = file.name.replace(/\.[^.]+$/, '').slice(0, 80);
  let draft: Template = { ...empty, name, subject: name, body: source };
  if (ext === 'html' || ext === 'htm') {
    draft.format = 'html';
    const title = source.match(/<title[^>]*>([^<]+)<\/title>/i)?.[1].trim();
    if (title) draft.subject = title.replace(/\s+/g, ' ').slice(0, 200);
  } else if (ext === 'json') {
    const item = JSON.parse(source);
    if (!item || typeof item !== 'object') throw new Error('请导入单个 JSON 模板对象');
    draft = { id: '', name: item.name ?? name, subject: item.subject ?? name,
      body: item.body ?? item.html ?? item.text, format: item.format ?? (item.html ? 'html' : 'text') };
  } else if (ext !== 'txt') throw new Error('请选择 HTML、TXT 或 JSON 模板');
  if (typeof draft.body !== 'string' || !draft.body.trim() || draft.body.length > 50000 ||
    typeof draft.subject !== 'string' || draft.subject.length > 200 || /[\x00-\x1f\x7f]/.test(draft.subject) ||
    typeof draft.name !== 'string' || !['html', 'text'].includes(draft.format)) {
    throw new Error('请检查模板格式，主题最多 200 字，正文为 1 到 50000 字');
  }
  return draft;
}
