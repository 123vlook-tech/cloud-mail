import { connect } from 'cloudflare:sockets';
import BizError from '../error/biz-error';
import verify from '../utils/verify-utils';

const encoder = new TextEncoder();
const crlf = '\r\n';

function base64(value) {
	const bytes = encoder.encode(value);
	let binary = '';
	for (let i = 0; i < bytes.length; i += 8192) {
		binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
	}
	return btoa(binary);
}

// Fold UTF-8 headers at character boundaries (RFC 2047).
function header(value) {
	return value.match(/.{1,10}/gu).map(part => '=?UTF-8?B?' + base64(part) + '?=').join(crlf + ' ');
}

export function validateMail(mail) {
	const fields = ['host', 'user', 'password', 'sender', 'to', 'unsubscribe', 'subject', 'address', 'body'];
	if (!fields.every(k => typeof mail?.[k] === 'string' && mail[k].trim()) ||
		typeof mail.name !== 'string' || mail.name.length > 100 || mail.subject.length > 200 ||
		mail.body.length > 50000 || mail.address.length > 500 ||
		['user', 'password', 'name', 'subject', 'address'].some(k => /[\x00-\x1f\x7f]/.test(mail[k]) || mail[k].length > 500)) {
		throw new BizError('请检查 SMTP 凭据、发件人及邮件内容', 400);
	}
	if (!verify.isDomain(mail.host) || mail.host.length > 253 || ![465, 587, 2525].includes(mail.port)) {
		throw new BizError('请使用 SMTP 主机名，端口支持 465、587 或 2525', 400);
	}
	for (const key of ['sender', 'to', 'unsubscribe']) {
		if (mail[key].length > 254 || !/^[a-z0-9._%+-]+@([a-z0-9-]+\.)+[a-z]{2,}$/i.test(mail[key])) {
			throw new BizError('请检查邮箱地址，每次只能提交一位收件人', 400);
		}
	}
}

function message(mail) {
	const from = mail.name ? header(mail.name) + ' <' + mail.sender + '>' : mail.sender;
	const body = [mail.body, '', '—', mail.address, '退订请发邮件至 ' + mail.unsubscribe + '，主题为 unsubscribe。'].join(crlf);
	return [
		'From: ' + from,
		'To: ' + mail.to,
		'Subject: ' + header(mail.subject),
		'Date: ' + new Date().toUTCString(),
		'Message-ID: <' + crypto.randomUUID() + '@' + mail.sender.split('@')[1] + '>',
		'List-Unsubscribe: <mailto:' + mail.unsubscribe + '?subject=unsubscribe>',
		'MIME-Version: 1.0',
		'Content-Type: text/plain; charset=utf-8',
		'Content-Transfer-Encoding: base64',
		'',
		base64(body.replace(/\r\n?|\n/g, crlf)).match(/.{1,76}/g).join(crlf),
		'.'
	].join(crlf);
}

// A reply can span multiple TCP reads and multiple SMTP lines. Never log server text.
function channel(socket) {
	const reader = socket.readable.getReader();
	const writer = socket.writable.getWriter();
	const decoder = new TextDecoder();
	let buffer = '';
	return {
		async command(command, ...allowed) {
			if (command !== null) await writer.write(encoder.encode(command + crlf));
			const lines = [];
			while (lines.length < 100) {
				while (!buffer.includes(crlf)) {
					const { value, done } = await reader.read();
					if (done || buffer.length > 8192) throw new Error('Invalid SMTP reply');
					buffer += decoder.decode(value, { stream: true });
				}
				const end = buffer.indexOf(crlf);
				const line = buffer.slice(0, end);
				buffer = buffer.slice(end + 2);
				const code = Number(line.slice(0, 3));
				if (!allowed.includes(code)) {
					if (code === 535) throw new BizError('SMTP 认证失败，请检查用户名和密钥');
					throw new BizError('SMTP 拒绝请求，请检查 Postal 日志，状态码 ' + code);
				}
				lines.push(line.slice(4));
				if (line[3] !== '-') return lines;
			}
			throw new Error('Too many SMTP lines');
		},
		release() {
			reader.releaseLock();
			writer.releaseLock();
		}
	};
}

export async function sendMarketing(mail, dial = connect) {
	validateMail(mail);
	let socket, timeout;
	async function deliver() {
		const implicit = mail.port === 465;
		socket = dial({ hostname: mail.host, port: mail.port }, { secureTransport: implicit ? 'on' : 'starttls' });
		let smtp = channel(socket);
		await smtp.command(null, 220);
		const ehlo = 'EHLO ' + mail.sender.split('@')[1];
		let capabilities = await smtp.command(ehlo, 250);
		if (!implicit) {
			await smtp.command('STARTTLS', 220);
			smtp.release();
			socket = socket.startTls();
			smtp = channel(socket);
			capabilities = await smtp.command(ehlo, 250);
		}
		const auth = capabilities.filter(line => /^AUTH[ =]/i.test(line)).join(' ').toUpperCase().split(/[ =]+/);
		if (auth.includes('PLAIN')) {
			await smtp.command('AUTH PLAIN ' + base64('\0' + mail.user + '\0' + mail.password), 235);
		} else if (auth.includes('LOGIN')) {
			await smtp.command('AUTH LOGIN', 334);
			await smtp.command(base64(mail.user), 334);
			await smtp.command(base64(mail.password), 235);
		} else {
			throw new BizError('服务器未提供 SMTP PLAIN 或 LOGIN 认证');
		}
		await smtp.command('MAIL FROM:<' + mail.sender + '>', 250);
		await smtp.command('RCPT TO:<' + mail.to + '>', 250, 251);
		await smtp.command('DATA', 354);
		await smtp.command(message(mail), 250);
		// The server has accepted DATA. A failed QUIT must not cause a duplicate retry.
		smtp.release();
	}
	try {
		await Promise.race([deliver(), new Promise((_, reject) => {
			timeout = setTimeout(() => reject(new Error('SMTP timeout')), 30000);
		})]);
	} catch (error) {
		if (error instanceof BizError) throw error;
		throw new BizError('SMTP 连接或提交失败，请核对 TLS、主机及 Postal 日志后再重试');
	} finally {
		clearTimeout(timeout);
		if (socket) await socket.close().catch(() => {});
	}
}
