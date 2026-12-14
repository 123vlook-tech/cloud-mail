import { bodyLimit } from 'hono/body-limit';
import app from '../hono/hono';
import result from '../model/result';
import BizError from '../error/biz-error';
import { listProfiles, loadProfile, saveProfile, removeProfile } from '../service/smtp-settings';
import { testConnection } from '../service/smtp';

app.use('/smtp/*', async (c, next) => {
	if (!c.env.admin || c.get('user')?.email !== c.env.admin) {
		return c.json(result.fail('仅管理员可以管理 SMTP', 403));
	}
	c.header('Cache-Control', 'no-store');
	await next();
});

app.use('/smtp/*', bodyLimit({ maxSize: 16384, onError: c => c.json(result.fail('SMTP 配置过大', 400)) }));

async function readInput(c) {
	const input = await c.req.json().catch(() => null);
	if (!input || typeof input !== 'object' || Array.isArray(input)) {
		throw new BizError('无效的 SMTP 配置', 400);
	}
	return input;
}

app.get('/smtp/profiles', async c => c.json(result.ok(await listProfiles(c.env))));

app.put('/smtp/profiles', async c => {
	await saveProfile(c.env, await readInput(c));
	return c.json(result.ok(await listProfiles(c.env)));
});

app.delete('/smtp/profiles', async c => {
	await removeProfile(c.env, c.req.query('domain'));
	return c.json(result.ok(await listProfiles(c.env)));
});

app.post('/smtp/test', async c => {
	const input = await readInput(c);
	// Saved credentials may only be used with their original endpoint.
	await testConnection(input.profile ? await loadProfile(c.env, input.profile) : input);
	return c.json(result.ok({ authenticated: true }));
});
