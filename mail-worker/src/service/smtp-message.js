import BizError from '../error/biz-error.js';
import verify from '../utils/verify-utils.js';

const crlf = '\r\n';
const encoder = new TextEncoder();

export function base64(value) {
	const bytes = typeof value === 'string' ? encoder.encode(value) : new Uint8Array(value);
	let binary = '';
	for (let i = 0; i < bytes.length; i += 8192) {
		binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
	}
	return btoa(binary);
}

export function checkAddress(value) {
	if (typeof value !== 'string' || value.length > 254 || !verify.isEmail(value)) {
		throw new BizError('邮箱地址格式不正确', 400);
	}
}

function header(value = '') {
	if (typeof value !== 'string' || value.length > 998 || /[\x00-\x1f\x7f]/.test(value)) {
		throw new BizError('邮件标题或发件名称无效', 400);
	}
	// Encode at character boundaries so that each RFC 2047 word fits on a line.
	return (value.match(/.{1,10}/gsu) || []).map(part => '=?UTF-8?B?' + base64(part) + '?=').join(crlf + ' ');
}

function textPart(type, text) {
	return ['Content-Type: text/' + type + '; charset=utf-8', 'Content-Transfer-Encoding: base64', '',
		base64(text.replace(/\r\n?|\n/g, crlf)).replace(/.{76}(?=.)/g, '$&' + crlf)].join(crlf);
}

function attachmentPart(item) {
	const filename = encodeURIComponent(item.filename || 'attachment').replace(/['()*]/g, c => '%' + c.charCodeAt(0).toString(16));
	const mime = item.contentType || item.mimeType || item.type;
	const type = typeof mime === 'string' && /^[\w.+-]+\/[\w.+-]+$/.test(mime) ? mime : 'application/octet-stream';
	const cid = item.contentId?.replace(/^<|>$/g, '');
	if (cid && !/^[\w.@+-]+$/.test(cid)) throw new BizError('内嵌图片标识无效', 400);
	const content = typeof item.content === 'string'
		? item.content.replace(/^data:[^,]*,/, '').replace(/\s/g, '')
		: base64(item.content);
	if (!content || /[^a-zA-Z0-9+/=]/.test(content) || content.length % 4 || /=(?!=?$)/.test(content)) {
		throw new BizError('附件内容无效', 400);
	}
	const headers = [
		'Content-Type: ' + type,
		'Content-Disposition: ' + (cid ? 'inline' : 'attachment') + "; filename*=UTF-8''" + filename,
		'Content-Transfer-Encoding: base64'
	];
	if (cid) headers.push('Content-ID: <' + cid + '>');
	// Keep large attachments in chunks, avoiding an additional full-message copy in the Worker.
	return function* () {
		yield headers.join(crlf) + crlf + crlf;
		const size = 76 * 512;
		for (let i = 0; i < content.length; i += size) {
			yield content.slice(i, i + size).replace(/.{76}(?=.)/g, '$&' + crlf);
			if (i + size < content.length) yield crlf;
		}
	};
}

function multipart(type, parts) {
	const boundary = 'mail-' + crypto.randomUUID();
	return function* () {
		yield 'Content-Type: multipart/' + type + '; boundary="' + boundary + '"' + crlf;
		for (const part of parts) {
			yield crlf + '--' + boundary + crlf;
			if (typeof part === 'string') yield part;
			else yield* part();
		}
		yield crlf + '--' + boundary + '--';
	};
}

export function makeMessage({ sender, name, recipients, subject, text = '', html, attachments = [], replyTo, inReplyTo, messageId, unsubscribeUrl }) {
	if (!Array.isArray(recipients) || !recipients.length) throw new BizError('请填写收件人', 400);
	[sender, ...recipients].forEach(checkAddress);
	if(messageId && (!/^[a-f0-9-]{36}@[a-zA-Z0-9.-]+$/.test(messageId)||messageId.split('@')[1]!==sender.split('@')[1]))throw new BizError('邮件标识无效',400);
	const id = '<' + (messageId || crypto.randomUUID() + '@' + sender.split('@')[1]) + '>';
	const headers = [
		'From: ' + (name ? header(name) + ' <' + sender + '>' : sender),
		'To: ' + recipients.join(',' + crlf + ' '),
		'Subject: ' + header(subject),
		'Date: ' + new Date().toUTCString(),
		'Message-ID: ' + id,
		'MIME-Version: 1.0'
	];
	if (unsubscribeUrl) {
		const url=new URL(unsubscribeUrl);
		if(url.protocol!=='https:'||url.username||url.password||url.search||url.hash||!/^\/api\/marketing-unsubscribe\/[0-9a-f-]{72}$/.test(url.pathname))throw new BizError('退订链接无效',400);
		headers.push('List-Unsubscribe: <'+url.href+'>','List-Unsubscribe-Post: List-Unsubscribe=One-Click');
	}
	if (replyTo) {
		checkAddress(replyTo);
		headers.push('Reply-To: ' + replyTo);
	}
	if (inReplyTo) {
		const parent = inReplyTo.replace(/^<|>$/g, '');
		if (/^[^<>\s\x00-\x1f\x7f]{1,950}$/.test(parent)) {
			headers.push('In-Reply-To: <' + parent + '>', 'References: <' + parent + '>');
		}
	}
	let body = textPart('plain', text || '');
	if (html) body = multipart('alternative', [body, textPart('html', html)]);
	const inline = attachments.filter(item => item.contentId).map(attachmentPart);
	const files = attachments.filter(item => !item.contentId).map(attachmentPart);
	if (inline.length) body = multipart('related', [body, ...inline]);
	if (files.length) body = multipart('mixed', [body, ...files]);
	return {
		id,
		*chunks() {
			// All body lines are base64 or MIME boundaries, so no SMTP dot escaping is needed.
			if (typeof body === 'string') yield headers.join(crlf) + crlf + body;
			else {
				yield headers.join(crlf) + crlf;
				yield* body();
			}
		}
	};
}
