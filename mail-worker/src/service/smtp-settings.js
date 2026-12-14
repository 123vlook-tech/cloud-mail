import BizError from '../error/biz-error';
import verify from '../utils/verify-utils';
import { validateConnection } from './smtp';
import { checkAddress } from './smtp-message';

const encode = value => new TextEncoder().encode(value);

function domainKey(value) {
	if (typeof value !== 'string' || value.length > 253 || (value !== '*' && !verify.isDomain(value))) {
		throw new BizError('请填写发件域名', 400);
	}
	return value.toLowerCase();
}

// Authenticate the routing fields as well, so a database edit cannot redirect a saved password.
async function keyFor(env) {
	const secret = env.smtp_encryption_key || env.jwt_secret;
	if (!secret) throw new BizError('缺少 SMTP 配置加密密钥');
	const material = await crypto.subtle.importKey('raw', encode(secret), 'HKDF', false, ['deriveKey']);
	return crypto.subtle.deriveKey({
		name: 'HKDF', hash: 'SHA-256', salt: encode('cloud-mail'), info: encode('smtp-credentials-v1')
	}, material, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

function aad({ domain, host, port, mode, sender }) {
	return encode(JSON.stringify([domain, host, port, mode, sender]));
}

async function tableExists(db) {
	return !!await db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='smtp_profiles'").first();
}

export async function listProfiles(env) {
	if (!await tableExists(env.db)) return [];
	const { results } = await env.db.prepare('SELECT domain, host, port, mode, sender FROM smtp_profiles ORDER BY domain').all();
	return results;
}

export async function saveProfile(env, form) {
	const domain = domainKey(form.domain);
	const { host, port, mode, sender = '', user, password } = form;
	if (sender !== '') checkAddress(sender);
	validateConnection(form);
	if (!mode) throw new BizError('请选择加密方式', 400);
	const iv = crypto.getRandomValues(new Uint8Array(12));
	const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad({ domain, host, port, mode, sender }) },
		await keyFor(env), encode(JSON.stringify({ user, password })));
	await env.db.prepare(`CREATE TABLE IF NOT EXISTS smtp_profiles (
		domain TEXT PRIMARY KEY, host TEXT NOT NULL, port INTEGER NOT NULL, mode TEXT NOT NULL,
		sender TEXT NOT NULL, iv BLOB NOT NULL, credentials BLOB NOT NULL
	)`).run();
	await env.db.prepare('INSERT OR REPLACE INTO smtp_profiles (domain,host,port,mode,sender,iv,credentials) VALUES (?,?,?,?,?,?,?)')
		.bind(domain, host, port, mode, sender, iv.buffer, ciphertext).run();
}

export async function removeProfile(env, domain) {
	if (await tableExists(env.db)) {
		await env.db.prepare('DELETE FROM smtp_profiles WHERE domain=?').bind(domainKey(domain)).run();
	}
}

export async function loadProfile(env, key, fallback = false) {
	const domain = domainKey(key);
	const row = await tableExists(env.db) && await env.db.prepare(
		'SELECT * FROM smtp_profiles WHERE domain IN (?,?) ORDER BY domain = ? DESC LIMIT 1'
	).bind(domain, fallback ? '*' : domain, domain).first();
	if (!row) throw new BizError('未配置发件服务器，请管理员在系统设置中添加 SMTP');
	try {
		const bytes = await crypto.subtle.decrypt({
			name: 'AES-GCM', iv: new Uint8Array(row.iv), additionalData: aad(row)
		}, await keyFor(env), new Uint8Array(row.credentials));
		const { host, port, mode, sender } = row;
		return { host, port, mode, sender, ...JSON.parse(new TextDecoder().decode(bytes)) };
	} catch {
		throw new BizError('无法解密 SMTP 凭据，请管理员重新保存配置');
	}
}
