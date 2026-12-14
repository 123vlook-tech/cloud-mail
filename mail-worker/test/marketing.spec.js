import { env, SELF } from 'cloudflare:test';
import { describe, expect, it, vi } from 'vitest';
import { sendMarketing } from '../src/service/marketing-smtp';
import jwt from '../src/utils/jwt-utils';
import KvConst from '../src/const/kv-const';

const mail = {
	host: 'smtp.example.com', port: 587, user: 'test', password: 'test',
	sender: 'news@example.com', name: '品牌', to: 'one@example.com',
	subject: '邮件测试', body: '正文\n.\n下一行', address: '公司地址', unsubscribe: 'bye@example.com'
};

function mockSocket(reply) {
	const writes = [];
	const socket = {
		readable: new ReadableStream({
			start(controller) {
				for (const chunk of reply) controller.enqueue(new TextEncoder().encode(chunk));
				controller.close();
			}
		}),
		writable: new WritableStream({ write(bytes) { writes.push(new TextDecoder().decode(bytes)); } }),
		close: vi.fn(async () => {}),
		writes
	};
	return socket;
}

describe('SMTP submissions', () => {
	it('upgrades before authentication and sends one MIME message', async () => {
		const plain = mockSocket(['220 smtp\r\n250-smtp\r\n250 STARTTLS\r\n220 ready\r\n']);
		const tls = mockSocket(['250-smtp\r\n250 AUTH PL', 'AIN\r\n235 ok\r\n250 ok\r\n250 ok\r\n354 data\r\n250 queued\r\n']);
		plain.startTls = () => tls;
		const dial = vi.fn(() => plain);
		await sendMarketing(mail, dial);
		expect(dial).toHaveBeenCalledWith({ hostname: mail.host, port: 587 }, { secureTransport: 'starttls' });
		expect(plain.writes).toEqual(['EHLO example.com\r\n', 'STARTTLS\r\n']);
		expect(tls.writes[1]).toMatch(/^AUTH PLAIN /);
		expect(tls.writes[3]).toBe('RCPT TO:<one@example.com>\r\n');
		const data = tls.writes[5];
		expect(data).toContain('List-Unsubscribe: <mailto:bye@example.com?subject=unsubscribe>');
		expect(data).toContain('To: one@example.com\r\n');
		const encoded = data.split('\r\n\r\n')[1].split('\r\n.')[0];
		const decoded = new TextDecoder().decode(Uint8Array.from(atob(encoded), c => c.charCodeAt(0)));
		expect(decoded).toContain('正文\r\n.\r\n下一行');
		expect(decoded).toContain('公司地址');
		expect(tls.close).toHaveBeenCalled();
	});

	it('supports implicit TLS and does not expose server text on login failure', async () => {
		const tls = mockSocket(['220 ready\r\n250 AUTH LOGIN\r\n334 login\r\n334 password\r\n535 private details\r\n']);
		const dial = vi.fn(() => tls);
		await expect(sendMarketing({ ...mail, port: 465 }, dial)).rejects.toThrow('SMTP 认证失败');
		expect(dial).toHaveBeenCalledWith({ hostname: mail.host, port: 465 }, { secureTransport: 'on' });
		expect(tls.writes).toHaveLength(4);
		expect(tls.close).toHaveBeenCalled();
	});

	it('never authenticates over plaintext if STARTTLS fails', async () => {
		const socket = mockSocket(['220 ready\r\n250 AUTH LOGIN\r\n454 not available\r\n']);
		await expect(sendMarketing(mail, () => socket)).rejects.toThrow('454');
		expect(socket.writes).toEqual(['EHLO example.com\r\n', 'STARTTLS\r\n']);
	});

	it.each([{ port: 25 }, { subject: 'a\r\nBcc: b@example.com' }, { to: 'a@example.com,b@example.com' }])(
		'rejects invalid mail before connecting: %o', async change => {
			const dial = vi.fn();
			await expect(sendMarketing({ ...mail, ...change }, dial)).rejects.toThrow();
			expect(dial).not.toHaveBeenCalled();
		}
	);
});

describe('marketing route', () => {
	async function post(email) {
		const headers = { 'Content-Type': 'application/json' };
		if (email) {
			const userId = 42;
			const token = crypto.randomUUID();
			headers.Authorization = await jwt.generateToken({ env }, { userId, token }, 60);
			await env.kv.put(KvConst.AUTH_INFO + userId, JSON.stringify({
				user: { email, userId }, tokens: [token], refreshTime: new Date().toISOString()
			}));
		}
		const response = await SELF.fetch('https://example.com/api/marketing/send', { method: 'POST', headers, body: '{}' });
		return (await response.json()).code;
	}

	it('requires login', async () => expect(await post()).toBe(401));
	it('rejects non-admin sessions', async () => expect(await post('someone@example.com')).toBe(403));
	it('checks the admin payload', async () => expect(await post(env.admin)).toBe(400));
});
