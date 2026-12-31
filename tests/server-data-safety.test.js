import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));

test('server refuses malformed persisted state without overwriting it', async (t) => {
  for (const file of ['config.json', 'users.json', 'growth.json']) {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'astra-data-safety-'));
    t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const target = path.join(dataDir, file);
    const original = '{ damaged but valuable data }\n';
    fs.writeFileSync(target, original, { flag: 'wx' });
    const child = spawn(process.execPath, ['server.js'], {
      cwd: root,
      stdio: 'ignore',
      env: { ...process.env, DATA_DIR: dataDir, PORT: '0', ADMIN_PASSWORD: 'data-safety-test-password' },
    });
    const result = await Promise.race([
      new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal }))),
      new Promise((resolve) => setTimeout(() => resolve(null), 5000)),
    ]);
    if (!result) {
      child.kill();
      await new Promise((resolve) => child.once('exit', resolve));
      assert.fail(`server did not reject malformed ${file}`);
    }
    assert.notEqual(result.code, 0, `server should reject malformed ${file}`);
    assert.equal(fs.readFileSync(target, 'utf8'), original, `${file} should remain untouched`);
  }
});

test('server does not create or upload empty state when KV restore is unavailable', async (t) => {
  let uploads = 0;
  const kvServer = http.createServer((req, res) => {
    if (req.method === 'PUT') uploads++;
    res.writeHead(503, { 'content-type': 'application/json' }).end('{"error":"temporarily unavailable"}');
  });
  await new Promise((resolve, reject) => {
    kvServer.once('error', reject);
    kvServer.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => new Promise((resolve) => kvServer.close(resolve)));

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'astra-kv-restore-safety-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const child = spawn(process.execPath, ['server.js'], {
    cwd: root,
    stdio: 'ignore',
    env: {
      ...process.env,
      DATA_DIR: dataDir,
      PORT: '0',
      ADMIN_PASSWORD: 'kv-restore-safety-password',
      KV_URL: `http://127.0.0.1:${kvServer.address().port}`,
      KV_NAMESPACE: 'safety-test',
      KV_TOKEN: 'test-token',
    },
  });
  const result = await Promise.race([
    new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal }))),
    new Promise((resolve) => setTimeout(() => resolve(null), 5000)),
  ]);
  if (!result) {
    child.kill();
    await new Promise((resolve) => child.once('exit', resolve));
    assert.fail('server should stop if cloud restore cannot be verified');
  }
  assert.notEqual(result.code, 0);
  assert.equal(uploads, 0, 'failed restore must never upload a fresh local baseline');
  assert.deepEqual(fs.readdirSync(dataDir), [], 'state files must not be initialized before restore succeeds');
});
