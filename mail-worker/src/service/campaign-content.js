import { parseHTML } from 'linkedom';
import BizError from '../error/biz-error';

export function checkContent({ subject = '', body, format = 'text' }, requireSubject = true) {
	if (typeof subject !== 'string' || (requireSubject && !subject.trim()) ||
		subject.length > 200 || /[\x00-\x1f\x7f]/.test(subject)) {
		throw new BizError('请填写有效的邮件主题，最多 200 个字符', 400);
	}
	if (typeof body !== 'string' || !body.trim() || body.length > 50000) {
		throw new BizError('请填写邮件正文，最多 50000 个字符', 400);
	}
	if (!['text', 'html'].includes(format)) throw new BizError('不支持的邮件格式', 400);
}

// Preview and SMTP delivery use the same rendered body and optional footer.
export function renderCampaign(mail, requireSubject = true) {
	checkContent(mail, requireSubject);
	const address = mail.address ?? '';
	if (typeof address !== 'string' || address.length > 500) throw new BizError('请检查邮件页脚', 400);
	const footer = address.trim();
	const suffix = footer ? '\r\n\r\n—\r\n' + footer : '';
	if (mail.format !== 'html') return { text: mail.body + suffix };

	const source = /<html[\s>]/i.test(mail.body) ? mail.body : '<html><body>' + mail.body + '</body></html>';
	const { document } = parseHTML(source);
	document.querySelectorAll('script,iframe,object,embed,form,input,button,base,link,meta[http-equiv],svg,math,template,frame,frameset').forEach(el => el.remove());
	for (const el of document.querySelectorAll('*')) {
		for (const { name, value } of [...el.attributes]) {
			if (/^on|^(srcdoc|srcset|ping|action|formaction|xlink:href)$/i.test(name) ||
				(/^(href|src|background)$/i.test(name) && !/^(https?:\/\/|mailto:|tel:|#|data:image\/(png|gif|jpeg|webp);base64,)/i.test(value.trim()))) {
				el.removeAttribute(name);
			}
		}
	}
	const plain = document.body.cloneNode(true);
	plain.querySelectorAll('style,title,head').forEach(el => el.remove());
	plain.querySelectorAll('img').forEach(el => el.replaceWith(el.getAttribute('alt') || ''));
	plain.querySelectorAll('a[href]').forEach(el => el.append(' (' + el.getAttribute('href') + ')'));
	plain.querySelectorAll('p,div,li,tr,h1,h2,h3,h4,h5,h6,br').forEach(el => el.after('\n'));
	const text = plain.textContent.trim();
	if (!text && !document.body.querySelector('img[src]')) throw new BizError('HTML 模板没有可显示的正文', 400);
	if (footer) {
		const p = document.createElement('p');
		p.style.whiteSpace = 'pre-wrap';
		p.textContent = '—\n' + footer;
		document.body.append(p);
	}
	return { text: (text || mail.subject || '') + suffix, html: document.toString() };
}
