import { bodyLimit } from 'hono/body-limit';
import { renderCampaign } from '../service/campaign-content';
import { listTemplates, readTemplate, saveTemplate, deleteTemplate } from '../service/campaign-templates';
import BizError from '../error/biz-error';
import app from '../hono/hono';
import result from '../model/result';
import { listProfiles, loadProfile } from '../service/smtp-settings';
import { sendMarketing } from '../service/smtp';
import { checkAddress } from '../service/smtp-message';
import emailUtils from '../utils/email-utils';

app.use('/marketing/*', async (c, next) => {
	if (!c.env.admin || c.get('user')?.email !== c.env.admin) {
		return c.json(result.fail('仅管理员可以发送营销邮件', 403));
	}
	c.header('Cache-Control', 'no-store');
	await next();
});

app.get('/marketing/senders', async c => {
	const profiles = await listProfiles(c.env);
	return c.json(result.ok(profiles.map(({ domain, sender }) => ({ domain, sender }))));
});

const contentLimit = bodyLimit({
	maxSize: 320000,
	onError: c => c.json(result.fail('邮件内容过长', 400))
});

async function input(c) {
	const data = await c.req.json().catch(() => null);
	if (!data || typeof data !== 'object' || Array.isArray(data)) throw new BizError('无效的请求', 400);
	return data;
}

app.post('/marketing/preview', contentLimit, async c => c.json(result.ok(renderCampaign(await input(c), false))));
app.get('/marketing/templates', async c => c.json(result.ok(await listTemplates(c.env.db))));
app.get('/marketing/templates/:id', async c => c.json(result.ok(await readTemplate(c.env.db, c.req.param('id')))));
app.post('/marketing/templates', contentLimit, async c => c.json(result.ok(await saveTemplate(c.env.db, await input(c)))));
app.put('/marketing/templates/:id', contentLimit, async c => {
	return c.json(result.ok(await saveTemplate(c.env.db, await input(c), c.req.param('id'))));
});
app.delete('/marketing/templates/:id', async c => {
	await deleteTemplate(c.env.db, c.req.param('id'));
	return c.json(result.ok());
});

app.post('/marketing/send', contentLimit, async c => {
	const mail = await input(c);
	if (['profile', 'host', 'port', 'mode', 'user', 'password'].some(key => Object.hasOwn(mail, key))) {
		return c.json(result.fail('发件服务器已改为按域名自动匹配，请刷新页面后重试', 400));
	}
	checkAddress(mail.sender);
	const profile = await loadProfile(c.env, emailUtils.getDomain(mail.sender));
	const sender = profile.sender || mail.sender;
	if (mail.expectedSender !== undefined && mail.expectedSender !== sender) {
		return c.json(result.fail('发件邮箱配置已变更，请刷新后重新确认', 409));
	}
	if(typeof mail.to !== 'string' || mail.to.toLowerCase() !== c.env.admin.toLowerCase()) {
		return c.json(result.fail('正式营销邮件请使用持久化队列；测试邮件仅允许管理员自己的邮箱',403));
	}
	await sendMarketing({ ...mail, ...profile, sender });
	return c.json(result.ok({ accepted: true }));
});
