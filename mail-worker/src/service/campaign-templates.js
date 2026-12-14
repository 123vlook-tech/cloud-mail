import BizError from '../error/biz-error';
import { checkContent } from './campaign-content';

async function ensureTable(db) {
	await db.prepare(`CREATE TABLE IF NOT EXISTS campaign_templates (
		id TEXT PRIMARY KEY, name TEXT UNIQUE NOT NULL, subject TEXT NOT NULL,
		body TEXT NOT NULL, format TEXT NOT NULL, updated INTEGER NOT NULL
	)`).run();
}

export async function listTemplates(db) {
	await ensureTable(db);
	const { results } = await db.prepare('SELECT id, name, format FROM campaign_templates ORDER BY updated DESC, name').all();
	return results;
}

export async function readTemplate(db, id) {
	await ensureTable(db);
	const row = await db.prepare('SELECT id, name, subject, body, format FROM campaign_templates WHERE id=?').bind(id).first();
	if (!row) throw new BizError('找不到该模板，请刷新列表', 404);
	return row;
}

export async function saveTemplate(db, data, id) {
	const name = typeof data.name === 'string' && data.name.trim();
	if (!name || name.length > 80 || /[\x00-\x1f\x7f]/.test(name)) throw new BizError('模板名称需为 1 到 80 个字符', 400);
	checkContent(data, false);
	await ensureTable(db);
	const params = [name, data.subject ?? '', data.body, data.format ?? 'text', Date.now(), id || crypto.randomUUID()];
	const sql = id
		? 'UPDATE OR IGNORE campaign_templates SET name=?,subject=?,body=?,format=?,updated=? WHERE id=?'
		: 'INSERT OR IGNORE INTO campaign_templates (name,subject,body,format,updated,id) VALUES (?,?,?,?,?,?)';
	const { meta } = await db.prepare(sql).bind(...params).run();
	if (!meta.changes) throw new BizError('模板名已存在或原模板已删除，请更换名称后另存', 409);
	return { id: params[5], name, format: data.format ?? 'text' };
}

export async function deleteTemplate(db, id) {
	await ensureTable(db);
	await db.prepare('DELETE FROM campaign_templates WHERE id=?').bind(id).run();
}
