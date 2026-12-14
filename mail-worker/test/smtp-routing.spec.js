import { env } from 'cloudflare:test';
import { expect, it, vi } from 'vitest';
import { dbInit } from '../src/init/init';
import { emailConst } from '../src/const/entity-const';
import emailService from '../src/service/email-service';
import { saveProfile } from '../src/service/smtp-settings';
import { sendSmtp } from '../src/service/smtp';

vi.mock('../src/service/smtp', async importOriginal => ({
	...await importOriginal(), sendSmtp: vi.fn(async () => '<sent@example.com>')
}));

it('routes local recipients internally and ordinary external mail via the sender profile', async () => {
	const c = {
		env: { db: env.db, kv: env.kv, jwt_secret: 'test-only', admin: 'admin@local.example', domain: ['local.example'] },
		req: { param: () => 'test-only' }, text: value => value, set: () => {}
	};
	await dbInit.init(c);
	await env.db.prepare("INSERT INTO user (user_id,email,password,salt) VALUES (1,?,'','')").bind(c.env.admin).run();
	await env.db.prepare("INSERT INTO account (account_id,user_id,email) VALUES (1,1,'team@local.example'), (2,1,?)")
		.bind(c.env.admin).run();
	const params = { accountId: 1, receiveEmail: [c.env.admin], subject: 'Test', text: 'Hello', content: '<p>Hello</p>' };
	await emailService.send(c, params, 1);
	expect(sendSmtp).not.toHaveBeenCalled();
	const mixed = { ...params, receiveEmail: [...params.receiveEmail, 'external@example.com'] };
	await expect(emailService.send(c, mixed, 1)).rejects.toThrow('未配置');
	const profile = { domain: '*', host: 'default.example', mode: 'tls', port: 465, user: 'test', password: 'test' };
	await saveProfile(c.env, profile);
	await saveProfile(c.env, { ...profile, domain: 'local.example', host: 'smtp.example', sender: 'fixed@example.com' });
	const [sent] = await emailService.send(c, mixed, 1);
	expect(sendSmtp).toHaveBeenCalledTimes(1);
	expect(sendSmtp).toHaveBeenCalledWith(expect.objectContaining({ host: 'smtp.example' }), expect.objectContaining({
		recipients: ['external@example.com'], sender: 'fixed@example.com', replyTo: 'team@local.example'
	}));
	expect(sent).toMatchObject({ status: emailConst.status.SENT, messageId: '<sent@example.com>' });
	const { results } = await env.db.prepare('SELECT status FROM email WHERE account_id=2').all();
	expect(results.map(r => r.status)).toEqual([emailConst.status.RECEIVE, emailConst.status.RECEIVE]);
});
