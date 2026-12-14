import app from '../hono/hono';
import result from '../model/result';
import { loadProfile } from '../service/smtp-settings';
import { sendMarketing } from '../service/smtp';
import { bodyLimit } from 'hono/body-limit';

app.post('/marketing/send', bodyLimit({
	maxSize: 256000,
	onError: c => c.json(result.fail('邮件内容过长', 400))
}), async c => {
	if (!c.env.admin || c.get('user')?.email !== c.env.admin) {
		return c.json(result.fail('仅管理员可以发送营销邮件', 403));
	}
	const mail = await c.req.json().catch(() => null);
	if (!mail) return c.json(result.fail('无效的请求', 400));
	if (mail.profile) {
		const profile = await loadProfile(c.env, mail.profile);
		await sendMarketing({ ...mail, ...profile, sender: profile.sender || mail.sender });
	} else {
		await sendMarketing(mail);
	}
	return c.json(result.ok({ accepted: true }));
});
