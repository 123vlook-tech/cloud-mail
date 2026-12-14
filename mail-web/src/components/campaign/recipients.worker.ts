import { read, utils } from '@e965/xlsx';
import { split, valid, type EmailColumn } from './addresses';

function csvText(data: ArrayBuffer) {
  const bytes = new Uint8Array(data);
  if (bytes[0] === 255 && bytes[1] === 254) return new TextDecoder('utf-16le').decode(data);
  if (bytes[0] === 254 && bytes[1] === 255) return new TextDecoder('utf-16be').decode(data);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(data);
  } catch {
    return new TextDecoder('gb18030').decode(data);
  }
}

async function columns(file: File) {
  const data = await file.arrayBuffer();
  const csv = /\.csv$/i.test(file.name);
  const book = read(csv ? csvText(data) : data, {
    type: csv ? 'string' : 'array', raw: true, cellHTML: false, cellText: false, cellFormula: false,
  });
  const results: EmailColumn[] = [];
  let count = 0;
  for (const [index, name] of book.SheetNames.entries()) {
    if (book.Workbook?.Sheets?.[index]?.Hidden) continue;
    const sheet = book.Sheets[name];
    const groups = new Map<number, EmailColumn>();
    // Iterate actual cells, not a potentially enormous, mostly empty worksheet range.
    for (const key of Object.keys(sheet)) {
      if (key.startsWith('!')) continue;
      const value = sheet[key]?.v;
      if (typeof value !== 'string' || !value.trim()) continue;
      const { c } = utils.decode_cell(key);
      const group = groups.get(c) || { label: name + ' · ' + utils.encode_col(c) + ' 列', addresses: [], invalid: 0 };
      const first = !groups.has(c);
      groups.set(c, group);
      if (first && !value.includes('@') && /mail|邮箱|邮件|地址|收件人/i.test(value)) {
        group.label += ' · ' + value.trim().slice(0, 32);
        continue;
      }
      const items = split(value.replace(/[^,，;；<>]*<([^<>]+)>/g, ' $1 '));
      for (const item of items) {
        if (valid(item)) {
          if (++count > 100000) throw new RangeError();
          group.addresses.push(item);
        } else group.invalid++;
      }
    }
    results.push(...Array.from(groups.values()).filter(group => group.addresses.length));
  }
  return results.sort((a, b) => b.addresses.length - a.addresses.length);
}

self.onmessage = async ({ data }) => {
  try {
    self.postMessage({ columns: await columns(data) });
  } catch (err) {
    self.postMessage({ error: err instanceof RangeError ? '表格过大，请拆分后导入' : '读取失败，请检查文件格式或移除工作簿密码' });
  }
};
