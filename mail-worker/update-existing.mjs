// Upload a version without touching domains, cron triggers or the database.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('.', import.meta.url));
const { CLOUDFLARE_ACCOUNT_ID: account, CLOUDFLARE_API_TOKEN: token, CLOUDFLARE_WORKER_NAME: name } = process.env;

async function get(path) {
  const url = 'https://api.cloudflare.com/client/v4/accounts/' + account + '/workers/scripts/' + name;
  const response = await fetch(url + path, {
    redirect: 'error', headers: { Authorization: 'Bearer ' + token },
  });
  if (!response.ok) {
    const detail = response.status === 404 ? 'Check NAME and CLOUDFLARE_ACCOUNT_ID.' : 'Check API token and Workers Scripts access.';
    throw new Error('Cannot read existing Worker (HTTP ' + response.status + '). ' + detail);
  }
  return (await response.json()).result;
}

async function current() {
  const { deployments } = await get('/deployments');
  const versions = deployments[0]?.versions;
  if (versions?.length !== 1 || versions[0].percentage !== 100) {
    throw new Error('Expected a single active Worker version. Stopping without changing traffic.');
  }
  return versions[0].version_id;
}

export function versionConfig(workerName, resources) {
  const { bindings, script_runtime: runtime } = resources;
  for (const [key, type] of Object.entries({ db: 'd1', kv: 'kv_namespace', assets: 'assets', admin: null, domain: null, jwt_secret: null })) {
    if (!bindings.some(b => b.name === key && (!type || type === b.type))) {
      throw new Error('Existing Cloud Mail binding missing or incompatible: ' + key);
    }
  }
  return {
    name: workerName, main: resolve(root, 'src/index.js'),
    compatibility_date: runtime.compatibility_date,
    compatibility_flags: runtime.compatibility_flags,
    assets: {
      binding: 'assets', directory: resolve(root, 'dist'),
      not_found_handling: 'single-page-application', run_worker_first: true,
    },
    // Cloudflare resolves inherit on the server. Do not serialize secret or variable values.
    unsafe: {
      bindings: bindings.filter(b => !['assets', 'secret_text', 'secret_key'].includes(b.type))
        .map(b => ({ name: b.name, type: 'inherit' })),
    },
  };
}

async function update() {
  const missing = [];
  if (!token) missing.push('CLOUDFLARE_API_TOKEN');
  if (!account) missing.push('CLOUDFLARE_ACCOUNT_ID');
  if (!name) missing.push('NAME');
  if (missing.length) throw new Error('Missing deployment settings: ' + missing.join(', '));
  if (!/^[a-f0-9]{32}$/i.test(account)) throw new Error('Invalid CLOUDFLARE_ACCOUNT_ID format');
  if (!/^[a-z0-9-]+$/.test(name)) throw new Error('Invalid Worker NAME format');
  const previous = await current();
  const { resources } = await get('/versions/' + previous);
  const config = versionConfig(name, resources);
  if (process.argv.includes('--check')) return;
  const dir = mkdtempSync(resolve(root, 'node_modules/.cloud-mail-update-'));
  const path = resolve(dir, 'wrangler.json');
  const output = resolve(dir, 'upload.jsonl');
  writeFileSync(path, JSON.stringify(config), { mode: 0o600 });
  const wrangler = (...args) => execFileSync(resolve(root, 'node_modules/.bin/wrangler'),
    ['versions', ...args, '--config', path], {
      cwd: root, stdio: 'inherit',
      env: { ...process.env, WRANGLER_OUTPUT_FILE_PATH: output, WRANGLER_SEND_METRICS: 'false' },
    });
  console.log('Current version:', previous);
  wrangler('upload');
  const records = readFileSync(output, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  const id = records.find(r => r.type === 'version-upload' && r.worker_name === name)?.version_id;
  if (!id || id === previous || await current() !== previous) throw new Error('Version mismatch. No traffic changed.');
  const next = (await get('/versions/' + id)).resources;
  versionConfig(name, next);
  for (const b of resources.bindings) {
    const found = next.bindings.find(n => n.name === b.name && n.type === b.type);
    if (!found || ['id', 'namespace_id', 'bucket_name', 'text', 'json'].some(k => JSON.stringify(b[k]) !== JSON.stringify(found[k]))) {
      throw new Error('Binding mismatch. No traffic changed: ' + b.name);
    }
  }
  wrangler('deploy', id + '@100%', '--yes');
  if (await current() !== id) throw new Error('Check the active version in Cloudflare.');
  console.log('Active version:', id);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    await update();
  } catch (error) {
    console.error('::error::' + error.message.replace(/[\r\n]/g, ' '));
    process.exitCode = 1;
  }
}
