import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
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
