import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));

async function reservePort() {
  const server = http.createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const port = server.address().port;
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return port;
}

async function waitForServer(child, url) {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`application exited early with ${child.exitCode}`);
    try {
      await fetch(`${url}/health`, { signal: AbortSignal.timeout(500) });
      return;
    } catch { await new Promise((resolve) => setTimeout(resolve, 100)); }
  }
  throw new Error('application did not start');
}

async function postJson(url, body, headers) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  let json;
  try { json = JSON.parse(text); } catch { json = null; }
  return { response, text, json };
}

test('KV sync keeps a newer local change queued while an older snapshot uploads', async (t) => {
  let releaseFirstUpload;
  const firstUploadStarted = new Promise((resolve) => { releaseFirstUpload = resolve; });
  let finishFirstUpload;
  const firstUploadGate = new Promise((resolve) => { finishFirstUpload = resolve; });
  const uploads = [];
  const kvServer = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (req.method === 'GET' && url.pathname.endsWith('/keys')) {
      res.writeHead(200, { 'content-type': 'application/json' }).end('{"keys":[]}');
      return;
    }
    if (req.method === 'PUT' && url.pathname.endsWith('/bulk')) {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      uploads.push(JSON.parse(raw));
      if (uploads.length === 1) {
        releaseFirstUpload();
        await firstUploadGate;
      }
      res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise((resolve, reject) => {
    kvServer.once('error', reject);
    kvServer.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => new Promise((resolve) => kvServer.close(resolve)));

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'astra-kv-sync-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const appPort = await reservePort();
  const app = `http://127.0.0.1:${appPort}`;
  const adminPassword = 'kv-sync-integration-password';
  const child = spawn(process.execPath, ['server.js'], {
    cwd: root,
    stdio: 'ignore',
    env: {
      ...process.env,
      DATA_DIR: dataDir,
      PORT: String(appPort),
      ADMIN_PASSWORD: adminPassword,
      KV_URL: `http://127.0.0.1:${kvServer.address().port}`,
      KV_NAMESPACE: 'sync-test',
      KV_TOKEN: 'sync-test-token',
      KV_SYNC_DEBOUNCE_MS: '10000',
      KV_SYNC_MIN_INTERVAL_MS: '1',
    },
  });
  t.after(async () => {
    if (child.exitCode === null) {
      const exited = new Promise((resolve) => child.once('exit', resolve));
      child.kill();
      await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 2000))]);
    }
  });
  await waitForServer(child, app);

  const adminHeaders = { 'x-admin-key': adminPassword };
  const inFlightSync = postJson(`${app}/admin/api/storage/sync`, {}, adminHeaders);
  await Promise.race([
    firstUploadStarted,
    new Promise((_, reject) => setTimeout(() => reject(new Error('first KV upload did not start')), 5000)),
  ]);
  const changed = await postJson(`${app}/admin/api/pricing/save`, { currency: 'USD' }, adminHeaders);
  assert.equal(changed.response.status, 200, changed.text);
  finishFirstUpload();
  const firstResult = await inFlightSync;
  assert.equal(firstResult.response.status, 200, firstResult.text);
  assert.ok(firstResult.json.storage.pending.includes('config.json'), 'change made during upload remains queued');

  const finalSync = await postJson(`${app}/admin/api/storage/sync`, {}, adminHeaders);
  assert.equal(finalSync.response.status, 200, finalSync.text);
  const latestConfig = uploads.at(-1).find((item) => item.key === 'state/config.json');
  assert.equal(JSON.parse(latestConfig.value).pricing.currency, 'USD');
});
