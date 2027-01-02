import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));

async function listen(t, server) {
  server.on('connection', (socket) => socket.on('error', () => {}));
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return server.address().port;
}

async function reservePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const port = server.address().port;
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return port;
}

async function waitForServer(child, url) {
  const deadline = Date.now() + 12_000;
  let lastError;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`application exited early with ${child.exitCode}`);
    try {
      await fetch(`${url}/health`, { signal: AbortSignal.timeout(500) });
      return;
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  throw new Error(`application did not start: ${lastError?.message || 'timeout'}`);
}

test('admin source/test-all tests enabled sources in parallel and returns per-source results', async (t) => {
  const hits = [];
  const upstream = http.createServer((req, res) => {
    hits.push(req.url);
    if (req.url === '/ok/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'demo-model' }] }));
    } else if (req.url === '/bad/v1/models') {
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'temporarily unavailable' }));
    } else {
      res.writeHead(404).end();
    }
  });
  const upstreamPort = await listen(t, upstream);

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'astra-test-all-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const adminPassword = 'test-all-admin-password';
  fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({
    version: 2,
    adminPassword,
    clientKeys: [],
    models: [{
      id: 'demo-model',
      enabled: true,
      sources: [
        { id: 'src-ok', name: '正常源', baseUrl: `http://127.0.0.1:${upstreamPort}/ok/v1`, apiKey: 'k1', enabled: true },
        { id: 'src-bad', name: '异常源', baseUrl: `http://127.0.0.1:${upstreamPort}/bad/v1`, apiKey: 'k2', enabled: true },
        { id: 'src-off', name: '已停用源', baseUrl: `http://127.0.0.1:${upstreamPort}/off/v1`, apiKey: 'k3', enabled: false },
      ],
    }],
  }));

  const appPort = await reservePort();
  const baseUrl = `http://127.0.0.1:${appPort}`;
  const child = spawn(process.execPath, ['server.js'], {
    cwd: root,
    stdio: 'ignore',
    env: { ...process.env, DATA_DIR: dataDir, PORT: String(appPort), ADMIN_PASSWORD: adminPassword, KV_NAMESPACE: '', KV_TOKEN: '' },
  });
  t.after(async () => {
    if (child.exitCode === null) {
      child.kill();
      await new Promise((resolve) => child.once('exit', resolve));
    }
  });
  await waitForServer(child, baseUrl);

  const response = await fetch(`${baseUrl}/admin/api/source/test-all`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-admin-key': adminPassword },
    body: '{}',
  });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.ok, true);
  assert.equal(body.total, 2);
  assert.equal(body.passed, 1);
  assert.equal(body.failed, 1);
  assert.deepEqual(body.results.map((r) => [r.modelId, r.sourceId, r.sourceName, r.ok]), [
    ['demo-model', 'src-ok', '正常源', true],
    ['demo-model', 'src-bad', '异常源', false],
  ]);
  assert.match(body.results[0].detail, /1 个模型/);
  assert.match(body.results[1].detail, /HTTP 503/);
  assert.equal(body.results[1].status, 503);
  assert.ok(body.state.models[0].sources.find((s) => s.id === 'src-ok').state.lastOkAt > 0);
  assert.ok(!hits.some((u) => u.startsWith('/off/')), 'disabled source must be skipped');
});

test('admin source/test-all-deep actually calls models, retries max_tokens, and bridges Responses-only sources', async (t) => {
  const seen = [];
  const upstream = http.createServer((req, res) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      let body = {};
      try { body = JSON.parse(raw || '{}'); } catch {}
      seen.push({ url: req.url, body });
      if (req.url === '/good/v1/chat/completions') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }] }));
      } else if (req.url === '/credit/v1/chat/completions') {
        if (body.max_tokens && body.max_tokens <= 512) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'OK' } }] }));
        } else {
          res.writeHead(402, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'This request requires more credits, or fewer max_tokens.' } }));
        }
      } else if (req.url === '/resp/v1/chat/completions') {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 'chat_completions_disabled', message: 'use responses' } }));
      } else if (req.url === '/resp/v1/responses') {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end('event: response.completed\ndata: {"type":"response.completed","response":{"id":"r1","status":"completed","output":[{"type":"message","content":[{"type":"output_text","text":"OK"}]}]}}\n\n');
      } else if (req.url === '/bad/v1/chat/completions') {
        res.writeHead(503, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'temporarily unavailable' } }));
      } else {
        res.writeHead(404).end();
      }
    });
  });
  const upstreamPort = await listen(t, upstream);

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'astra-test-all-deep-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const adminPassword = 'test-all-deep-admin-password';
  fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({
    version: 2,
    adminPassword,
    clientKeys: [],
    models: [{
      id: 'demo-model',
      enabled: true,
      sources: [
        { id: 'src-chat', name: '普通对话源', baseUrl: `http://127.0.0.1:${upstreamPort}/good/v1`, apiKey: 'k1', enabled: true },
        { id: 'src-credit', name: '需要限额源', baseUrl: `http://127.0.0.1:${upstreamPort}/credit/v1`, apiKey: 'k2', enabled: true },
        { id: 'src-resp', name: 'Responses 源', baseUrl: `http://127.0.0.1:${upstreamPort}/resp/v1`, apiKey: 'k3', model: 'mapped-model', enabled: true },
        { id: 'src-bad', name: '异常源', baseUrl: `http://127.0.0.1:${upstreamPort}/bad/v1`, apiKey: 'k4', enabled: true },
        { id: 'src-off', name: '停用源', baseUrl: `http://127.0.0.1:${upstreamPort}/off/v1`, apiKey: 'k5', enabled: false },
      ],
    }],
  }));

  const appPort = await reservePort();
  const baseUrl = `http://127.0.0.1:${appPort}`;
  const child = spawn(process.execPath, ['server.js'], {
    cwd: root,
    stdio: 'ignore',
    env: { ...process.env, DATA_DIR: dataDir, PORT: String(appPort), ADMIN_PASSWORD: adminPassword, KV_NAMESPACE: '', KV_TOKEN: '', DEEP_TEST_TIMEOUT_MS: '5000' },
  });
  t.after(async () => {
    if (child.exitCode === null) {
      child.kill();
      await new Promise((resolve) => child.once('exit', resolve));
    }
  });
  await waitForServer(child, baseUrl);

  const response = await fetch(`${baseUrl}/admin/api/source/test-all-deep`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-admin-key': adminPassword },
    body: '{}',
  });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.ok, true);
  assert.equal(body.deep, true);
  assert.equal(body.total, 4);
  assert.equal(body.passed, 3);
  assert.equal(body.failed, 1);
  assert.equal(body.totalModels, 1);
  assert.equal(body.usableModels, 1);
  assert.deepEqual(body.results.map((r) => [r.sourceId, r.ok, r.protocol, r.category]), [
    ['src-chat', true, 'chat', 'ok'],
    ['src-credit', true, 'chat', 'ok'],
    ['src-resp', true, 'responses', 'ok'],
    ['src-bad', false, 'chat', 'upstream_error'],
  ]);
  assert.ok(body.results.every((r) => !('state' in r)));
  assert.ok(!seen.some((x) => x.url.startsWith('/off/')), 'disabled source must be skipped');
  assert.ok(seen.some((x) => x.url === '/credit/v1/chat/completions' && x.body.max_tokens === 64), 'credit-limited source should retry with a bounded max_tokens');
  assert.ok(seen.some((x) => x.url === '/resp/v1/responses' && x.body.model === 'mapped-model' && x.body.stream === true), 'Responses bridge should use mapped model and streaming');
});
