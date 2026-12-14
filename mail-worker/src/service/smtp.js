import { connect } from 'cloudflare:sockets';
import BizError from '../error/biz-error';
import verify from '../utils/verify-utils';
import { base64, checkAddress, makeMessage } from './smtp-message';

const encoder = new TextEncoder();
const crlf = '\r\n';

export function validateConnection({ host, port, mode, user, password }) {
	if (typeof host !== 'string' || !verify.isDomain(host) || host.length > 253 || !Number.isInteger(port) ||
		port < 1 || port > 65535 || port === 25 || (mode !== undefined && !['tls', 'starttls'].includes(mode))) {
		throw new BizError('请检查 SMTP 主机名、端口和加密方式，Cloudflare 不支持出站端口 25', 400);
	}
	if (![user, password].every(value => typeof value === 'string' && value.trim() &&
		value.length <= 500 && !/[\x00-\x1f\x7f]/.test(value))) {
		throw new BizError('请检查 SMTP 用户名和密码', 400);
	}
}

export async function sendMarketing(mail, dial) {
	const address = mail.address ?? '';
	const reply = mail.unsubscribe ?? '';
	if (!['body', 'subject'].every(k => typeof mail[k] === 'string' && mail[k].trim()) ||
		mail.body.length > 50000 || mail.subject.length > 200 || typeof address !== 'string' || address.length > 500) {
		throw new BizError('请检查邮件主题、正文及页脚', 400);
	}
	if (typeof reply !== 'string') throw new BizError('请检查退订接收邮箱', 400);
	const unsubscribe = reply.trim() || mail.sender;
	checkAddress(unsubscribe);
	const lines = [mail.body, '', '—'];
	if (address.trim()) lines.push(address.trim());
	lines.push('退订请发邮件至 ' + unsubscribe + '，主题为 unsubscribe。');
	return sendSmtp(mail, {
		name: mail.name, sender: mail.sender, recipients: [mail.to],
		subject: mail.subject, text: lines.join(crlf), unsubscribe
	}, dial);
}

// Only return known reasons. SMTP replies can echo credentials or personal data.
function rejection(stage, code, line) {
	const prefix = 'SMTP ' + code + '（' + stage + '）';
	if (code === 530) {
		if (/From\/Sender name is not valid/i.test(line)) {
			return new BizError(prefix + '发件地址未获授权。请核对实际发件邮箱和固定发件邮箱的域名拼写，并确认该域名已在当前 SMTP 凭据所属的服务器上验证。');
		}
		if (/STARTTLS|TLS required|encryption required/i.test(line)) {
			return new BizError(prefix + '服务器要求加密连接，请核对端口和 TLS 模式。');
		}
		if (/authentication required|authenticate first|not authenticated/i.test(line)) {
			return new BizError(prefix + '服务器要求身份认证，请检查 SMTP 凭据与外发权限。');
		}
		return new BizError(prefix + '服务器拒绝请求，请核对发件域名授权、认证及加密设置。');
	}
	if (code === 535) {
		if (/server has been suspended/i.test(line)) return new BizError(prefix + '发件服务器已暂停，请联系服务商。');
		return new BizError(prefix + 'SMTP 认证失败，请检查用户名和密钥。');
	}
	return new BizError(prefix + '服务器拒绝请求，请检查 SMTP 服务商日志。');
}

// A reply can span multiple TCP reads and multiple SMTP lines. Never log server text.
function channel(socket) {
	const reader = socket.readable.getReader();
	const writer = socket.writable.getWriter();
	const decoder = new TextDecoder();
	let buffer = '';
	return {
		async command(stage, command, ...allowed) {
			if (typeof command === 'string') await writer.write(encoder.encode(command + crlf));
			else if (command) {
				for (const chunk of command.chunks()) await writer.write(encoder.encode(chunk));
				await writer.write(encoder.encode(crlf + '.' + crlf));
			}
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
				if (!allowed.includes(code)) throw rejection(stage, code, line);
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

export async function sendSmtp(connection, mail, dial = connect) {
	const message = makeMessage(mail);
	await submit(connection, mail.sender.split('@')[1], async smtp => {
		await smtp.command('MAIL FROM', 'MAIL FROM:<' + mail.sender + '>', 250);
		for (const recipient of mail.recipients) {
			await smtp.command('RCPT TO', 'RCPT TO:<' + recipient + '>', 250, 251);
		}
		await smtp.command('DATA', 'DATA', 354);
		await smtp.command('提交邮件', message, 250);
	}, dial);
	return message.id;
}

export async function testConnection(connection, dial = connect) {
	if (connection.sender) checkAddress(connection.sender);
	await submit(connection, connection.sender?.split('@')[1] || 'cloud-mail.invalid', null, dial);
}

async function submit(connection, domain, send, dial) {
	validateConnection(connection);
	let socket, timeout;
	async function deliver() {
		const implicit = connection.mode ? connection.mode === 'tls' : connection.port === 465;
		socket = dial({ hostname: connection.host, port: connection.port }, { secureTransport: implicit ? 'on' : 'starttls' });
		let smtp = channel(socket);
		await smtp.command('连接问候', null, 220);
		const ehlo = 'EHLO ' + domain;
		let capabilities = await smtp.command('EHLO', ehlo, 250);
		if (!implicit) {
			await smtp.command('STARTTLS', 'STARTTLS', 220);
			smtp.release();
			socket = socket.startTls();
			smtp = channel(socket);
			capabilities = await smtp.command('EHLO', ehlo, 250);
		}
		const auth = capabilities.filter(line => /^AUTH[ =]/i.test(line)).join(' ').toUpperCase().split(/[ =]+/);
		if (auth.includes('PLAIN')) {
			await smtp.command('AUTH PLAIN', 'AUTH PLAIN ' + base64('\0' + connection.user + '\0' + connection.password), 235);
		} else if (auth.includes('LOGIN')) {
			await smtp.command('AUTH LOGIN', 'AUTH LOGIN', 334);
			await smtp.command('AUTH LOGIN', base64(connection.user), 334);
			await smtp.command('AUTH LOGIN', base64(connection.password), 235);
		} else {
			throw new BizError('服务器未提供 SMTP PLAIN 或 LOGIN 认证');
		}
		if (send) await send(smtp);
		// The server has accepted DATA. A failed QUIT must not cause a duplicate retry.
		smtp.release();
	}
	try {
		await Promise.race([deliver(), new Promise((_, reject) => {
			timeout = setTimeout(() => reject(new Error('SMTP timeout')), 30000);
		})]);
	} catch (error) {
		if (error instanceof BizError) throw error;
		throw new BizError('SMTP 连接或提交失败，请核对 TLS、主机及 SMTP 服务商日志后再重试');
	} finally {
		clearTimeout(timeout);
		if (socket) await socket.close().catch(() => {});
	}
}
