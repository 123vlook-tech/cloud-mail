import { env, SELF } from 'cloudflare:test';
import { describe, expect, it, vi } from 'vitest';
import { renderCampaign } from '../src/service/campaign-content';
import PostalMime from 'postal-mime';
import { loadProfile, saveProfile } from '../src/service/smtp-settings';
import { sendSmtp, testConnection, sendMarketing } from '../src/service/smtp';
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
		expect(data).not.toContain('List-Unsubscribe:');
		expect(data).toContain('To: one@example.com\r\n');
		const encoded = data.split('\r\n\r\n')[1].split('\r\n.')[0];
		const decoded = new TextDecoder().decode(Uint8Array.from(atob(encoded), c => c.charCodeAt(0)));
		expect(decoded).toContain('正文\r\n.\r\n下一行');
		expect(decoded).toBe('正文\r\n.\r\n下一行\r\n\r\n—\r\n公司地址');
		expect(tls.close).toHaveBeenCalled();
	});

	it.each([undefined, '', '   '])('allows optional sender fields to be blank (%s)', async value => {
		const tls = mockSocket(['220 ready\r\n250 AUTH PLAIN\r\n235 ok\r\n250 ok\r\n250 ok\r\n354 data\r\n250 queued\r\n']);
		await sendMarketing({ ...mail, mode: 'tls', name: undefined, address: value, unsubscribe: value }, () => tls);
		const data = tls.writes[5];
		expect(data).not.toContain('List-Unsubscribe:');
		const parsed = await new PostalMime().parse(data);
		expect(parsed.from.address).toBe(mail.sender);
		expect(parsed.text.trim().replaceAll('\r\n', '\n')).toBe(mail.body);
	});

	it('previews and submits the same HTML with escaped footer and plain text alternative', async () => {
		const html = {
			...mail, mode: 'tls', format: 'html', address: '<footer>',
			body: '<html><head><title>News</title></head><body><h2 onclick="bad()">本周</h2><script>bad()</script><a href="https://example.com">详情</a></body></html>'
		};
		const preview = renderCampaign(html);
		expect(preview.html).not.toMatch(/script|onclick|bad\(\)|退订/i);
		expect(preview.html).toContain('&lt;footer&gt;');
		expect(preview.text).toContain('详情 (https://example.com)');
		const tls = mockSocket(['220 ready\r\n250 AUTH PLAIN\r\n235 ok\r\n250 ok\r\n250 ok\r\n354 data\r\n250 queued\r\n']);
		await sendMarketing(html, () => tls);
		const raw = tls.writes.slice(5, -1).join('');
		expect(raw).not.toContain('List-Unsubscribe:');
		const parsed = await new PostalMime().parse(raw);
		const normalize = value => value.trim().replaceAll('\r\n', '\n');
		expect(normalize(parsed.html)).toBe(normalize(preview.html));
		expect(normalize(parsed.text)).toBe(normalize(preview.text));
	});

	it('supports implicit TLS and does not expose server text on login failure', async () => {
		const tls = mockSocket(['220 ready\r\n250 AUTH LOGIN\r\n334 login\r\n334 password\r\n535 private details\r\n']);
		const dial = vi.fn(() => tls);
		await expect(sendMarketing({ ...mail, port: 465 }, dial)).rejects.toThrow('SMTP 认证失败');
		expect(dial).toHaveBeenCalledWith({ hostname: mail.host, port: 465 }, { secureTransport: 'on' });
		expect(tls.writes).toHaveLength(4);
		expect(tls.close).toHaveBeenCalled();
	});

	it.each([
		['530 5.7.0 Must issue a STARTTLS command first', 'AUTH PLAIN', '加密连接'],
		['235 OK\r\n250 OK\r\n530 Authentication required', 'RCPT TO', '身份认证'],
		['235 OK\r\n250 OK\r\n250 OK\r\n354 data\r\n530 From/Sender name is not valid', '提交邮件', '域名拼写'],
		['235 OK\r\n530 Other reason', 'MAIL FROM', '发件域名授权']
	])('classifies SMTP errors at %s without leaking the response', async (reply, stage, reason) => {
		const tls = mockSocket(['220 ready\r\n250 AUTH PLAIN\r\n' + reply + ' private-server-details\r\n']);
		const result = sendMarketing({ ...mail, mode: 'tls' }, () => tls);
		await expect(result).rejects.toThrow('530（' + stage + '）');
		await expect(result).rejects.toThrow(reason);
		await expect(result).rejects.not.toThrow('private-server-details');
		expect(tls.close).toHaveBeenCalledTimes(1);
	});

	it('tests the configured port with encryption and no message', async () => {
		const tls = mockSocket(['220 ready\r\n250 AUTH PLAIN\r\n235 ok\r\n']);
		const dial = vi.fn(() => tls);
		await testConnection({ ...mail, mode: 'tls', port: 2465 }, dial);
		expect(dial).toHaveBeenCalledWith({ hostname: mail.host, port: 2465 }, { secureTransport: 'on' });
		expect(tls.writes).toHaveLength(2);
		expect(tls.writes[1]).toMatch(/^AUTH PLAIN /);
	});

	it('does not submit DATA when any recipient was rejected', async () => {
		const tls = mockSocket(['220 ready\r\n250 AUTH PLAIN\r\n235 ok\r\n250 ok\r\n250 ok\r\n550 refused\r\n']);
		await expect(sendSmtp({ ...mail, mode: 'tls' }, {
			sender: mail.sender, recipients: [mail.to, 'another@example.com'], subject: mail.subject
		}, () => tls)).rejects.toThrow('550');
		expect(tls.writes.join('')).not.toContain('DATA');
	});

	it('round-trips a regular reply with Unicode, an inline image and an attachment', async () => {
		const tls = mockSocket(['220 ready\r\n250 AUTH PLAIN\r\n235 ok\r\n250 ok\r\n250 ok\r\n354 data\r\n250 queued\r\n']);
		const subject = '测试邮件💌'.repeat(12);
		const id = await sendSmtp({ ...mail, mode: 'tls' }, {
			name: mail.name, sender: mail.sender, recipients: [mail.to], subject,
			text: '正文', html: '<img src="cid:logo">', replyTo: 'replies@example.com', inReplyTo: '<abc@example.com>',
			attachments: [
				{ filename: 'logo.png', mimeType: 'image/png', contentId: 'logo', content: new Uint8Array([1, 2, 3]).buffer },
				{ filename: '文件.txt', content: 'YWJjZA==' }
			]
		}, () => tls);
		const parsed = await new PostalMime().parse(tls.writes.slice(5, -1).join(''));
		expect(parsed).toMatchObject({ subject, messageId: id, inReplyTo: '<abc@example.com>' });
		expect(parsed.replyTo[0].address).toBe('replies@example.com');
		expect(parsed.html).toContain('cid:logo');
		expect(parsed.text.trim()).toBe('正文');
		expect(parsed.attachments[0].contentId).toBe('<logo>');
		expect(parsed.attachments[1].filename).toBe('文件.txt');
		expect(new TextDecoder().decode(parsed.attachments[1].content)).toBe('abcd');
	});

	it('never authenticates over plaintext if STARTTLS fails', async () => {
		const socket = mockSocket(['220 ready\r\n250 AUTH LOGIN\r\n454 not available\r\n']);
		await expect(sendMarketing(mail, () => socket)).rejects.toThrow('454');
		expect(socket.writes).toEqual(['EHLO example.com\r\n', 'STARTTLS\r\n']);
	});

	it.each([{ format: 'unknown' }, { address: 'a'.repeat(501) }, { port: 25 }, { subject: 'a\r\nBcc: b@example.com' }, { to: 'a@example.com,b@example.com' }])(
		'rejects invalid mail before connecting: %o', async change => {
			const dial = vi.fn();
			await expect(sendMarketing({ ...mail, ...change }, dial)).rejects.toThrow();
			expect(dial).not.toHaveBeenCalled();
		}
	);
});

describe('marketing route', () => {
	async function request(email, path = '/marketing/send', method = 'POST', data = {}) {
		const headers = { 'Content-Type': 'application/json' };
		if (email) {
			const userId = 42;
			const token = crypto.randomUUID();
			headers.Authorization = await jwt.generateToken({ env }, { userId, token }, 60);
			await env.kv.put(KvConst.AUTH_INFO + userId, JSON.stringify({
				user: { email, userId }, tokens: [token], refreshTime: new Date().toISOString()
			}));
		}
		const body = ['POST', 'PUT'].includes(method) ? JSON.stringify(data) : undefined;
		const response = await SELF.fetch('https://example.com/api' + path, { method, headers, body });
		return response.json();
	}

	it('requires login', async () => expect((await request()).code).toBe(401));
	it('rejects non-admin sessions', async () => expect((await request('someone@example.com')).code).toBe(403));
	it('checks the admin payload', async () => expect((await request(env.admin)).code).toBe(400));

	const config = { domain: 'example.com', host: 'smtp.example.com', port: 2525, mode: 'starttls', sender: '' };
	const credentials = { user: 'smtp-user', password: 'fake-password-for-test' };

	it.each([['POST', '/marketing/preview'], ['GET', '/marketing/templates'], ['POST', '/marketing/templates'],
		['PUT', '/marketing/templates/1'], ['GET', '/marketing/templates/1'], ['DELETE', '/marketing/templates/1'], ['GET', '/marketing/senders'], ['GET', '/smtp/profiles'], ['PUT', '/smtp/profiles'], ['DELETE', '/smtp/profiles'], ['POST', '/smtp/test']])(
		'restricts %s %s to the administrator', async (method, path) => {
			expect((await request('other@example.com', path, method)).code).toBe(403);
		}
	);

	it('previews drafts without SMTP credentials or campaign recipients', async () => {
		const preview = data => request(env.admin, '/marketing/preview', 'POST', data);
		expect((await preview({ body: '自定义内容' })).data).toEqual({ text: '自定义内容' });
		const html = (await preview({ format: 'html', body: '<p>你好</p><iframe src="evil"></iframe>' })).data;
		expect(html.html).toContain('<p>你好</p>');
		expect(html.html).not.toContain('iframe');
		expect((await preview({ format: 'html', body: '<script>bad()</script>' })).code).toBe(400);
		expect((await preview({ body: 'a'.repeat(50001) })).code).toBe(400);
	});

	it('stores, lists, edits and deletes only template content for the administrator', async () => {
		const path = '/marketing/templates';
		const draft = { name: '新品', subject: '上市', body: '<p>欢迎</p>', format: 'html' };
		expect((await request(env.admin, path, 'GET')).data).toEqual([]);
		const saved = await request(env.admin, path, 'POST', { ...draft, to: 'nobody@example.com', password: 'private' });
		expect(saved.code).toBe(200);
		const id = saved.data.id;
		const url = path + '/' + id;
		expect((await request(env.admin, path, 'GET')).data).toEqual([{ name: draft.name, id, format: 'html' }]);
		expect((await request(env.admin, url, 'GET')).data).toEqual({ ...draft, id });
		expect((await request(env.admin, path, 'POST', draft)).code).toBe(409);
		expect((await request(env.admin, path, 'POST', { ...draft, name: '' })).code).toBe(400);
		expect((await request(env.admin, url, 'PUT', { ...draft, subject: '修改' })).code).toBe(200);
		expect((await request(env.admin, url, 'GET')).data.subject).toBe('修改');
		expect((await request(env.admin, url, 'DELETE')).code).toBe(200);
		expect((await request(env.admin, url, 'GET')).code).toBe(404);
	});

	it('rejects wildcard profiles and ignores retired wildcard rows', async () => {
		await expect(saveProfile(env, { ...config, ...credentials, domain: '*' })).rejects.toThrow('发件域名');
		await saveProfile(env, { ...config, ...credentials });
		await env.db.prepare("UPDATE smtp_profiles SET domain='*'").run();
		expect((await request(env.admin, '/smtp/profiles', 'GET')).data).toEqual([]);
		expect((await request(env.admin, '/marketing/senders', 'GET')).data).toEqual([]);
		await expect(loadProfile(env, '*')).rejects.toThrow('发件域名');
		await expect(loadProfile(env, 'example.com')).rejects.toThrow('未配置');
	});

	it('rejects manual SMTP settings and unmatched domains for campaigns', async () => {
		expect((await request(env.admin, '/marketing/send', 'POST', mail)).code).toBe(400);
		expect((await request(env.admin, '/marketing/send', 'POST', { sender: mail.sender, profile: '*' })).code).toBe(400);
		const missing = await request(env.admin, '/marketing/send', 'POST', { sender: mail.sender });
		expect(missing.message).toContain('未配置');
	});

	it('saves encrypted settings, lists metadata only, tests routing and removes profiles', async () => {
		const path = '/smtp/profiles';
		expect((await request(env.admin, path, 'GET')).data).toEqual([]);
		const profile = { ...config, ...credentials };
		expect((await request(env.admin, path, 'PUT', profile)).data).toEqual([config]);
		expect((await request(env.admin, path, 'GET')).data).toEqual([config]);
		expect((await request(env.admin, '/marketing/senders', 'GET')).data).toEqual([{ domain: config.domain, sender: '' }]);
		const row = await env.db.prepare('SELECT * FROM smtp_profiles').first();
		expect(new TextDecoder().decode(new Uint8Array(row.credentials))).not.toContain(credentials.password);
		await saveProfile(env, { ...profile, domain: 'Foo.Example.com', host: 'other.example.com' });
		expect(await loadProfile(env, 'foo.example.com')).toMatchObject({ ...credentials, host: 'other.example.com' });
		expect(await loadProfile(env, 'EXAMPLE.COM')).toMatchObject({ ...credentials, host: config.host });
		await expect(loadProfile(env, 'bar.example.com')).rejects.toThrow('未配置');
		expect((await request(env.admin, path + '?domain=foo.example.com', 'DELETE')).data).toEqual([config]);
		await env.db.prepare('UPDATE smtp_profiles SET host=?').bind('swapped.example.com').run();
		await expect(loadProfile(env, config.domain)).rejects.toThrow('无法解密');
	});
});
