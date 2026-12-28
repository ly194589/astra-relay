// astra-relay — 极简单文件 OpenAI 兼容中转
//
//   GET  /               状态页
//   GET  /health         健康检查
//   GET  /v1/models      模型列表（需鉴权）
//   POST /v1/chat/completions   透传到上游同名接口
//   POST /v1/responses          透传到上游同名接口
//   POST /v1/embeddings / /v1/completions  透传
//
// 环境变量：
//   UPSTREAM_BASE_URL   上游 OpenAI 兼容地址，如 https://arcabox.org/v1
//   UPSTREAM_API_KEY    上游密钥
//   API_KEYS            本中转允许的客户端密钥（逗号分隔）
//   MODELS              允许的模型（逗号分隔，留空 = 全部放行）
//   PORT                监听端口，默认 8080

import http from 'node:http';

const PORT = Number(process.env.PORT || 8080);
const UPSTREAM_BASE = (process.env.UPSTREAM_BASE_URL || '').replace(/\/+$/, '');
const UPSTREAM_KEY = process.env.UPSTREAM_API_KEY || '';
const API_KEYS = (process.env.API_KEYS || '').split(',').map((s) => s.trim()).filter(Boolean);
const MODELS = (process.env.MODELS || '').split(',').map((s) => s.trim()).filter(Boolean);
const PROXY_PATHS = new Set(['/v1/chat/completions', '/v1/responses', '/v1/embeddings', '/v1/completions']);

// UPSTREAM_BASE_URL 既可以写 https://host 也可以写 https://host/v1，这里统一拼出上游完整地址
function upstreamUrl(pathname, search) {
  if (UPSTREAM_BASE.endsWith('/v1') && pathname.startsWith('/v1/')) {
    return UPSTREAM_BASE + pathname.slice(3) + search;
  }
  return UPSTREAM_BASE + pathname + search;
}

if (!UPSTREAM_BASE || !UPSTREAM_KEY || API_KEYS.length === 0) {
  console.error('[astra-relay] 缺少必要环境变量：UPSTREAM_BASE_URL / UPSTREAM_API_KEY / API_KEYS');
  process.exit(1);
}

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-headers': 'authorization, content-type, x-api-key, openai-beta',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
};

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    ...CORS,
  });
  res.end(body);
}

function readBody(req, limit = 64 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error('request body too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function authorized(req) {
  const auth = req.headers['authorization'] || '';
  const m = /^Bearer\s+(.+)$/i.exec(auth);
  if (m && API_KEYS.includes(m[1].trim())) return true;
  const xkey = req.headers['x-api-key'];
  return typeof xkey === 'string' && API_KEYS.includes(xkey.trim());
}

const server = http.createServer(async (req, res) => {
  const started = Date.now();
  const u = new URL(req.url, 'http://local');
  let status = 500;
  let note = '';
  try {
    if (req.method === 'OPTIONS') {
      status = 204;
      res.writeHead(204, CORS);
      return res.end();
    }

    if (req.method === 'GET' && (u.pathname === '/' || u.pathname === '/health')) {
      status = 200;
      return sendJson(res, 200, { status: 'ok', service: 'astra-relay', upstream: UPSTREAM_BASE });
    }

    if (req.method === 'GET' && u.pathname === '/v1/models') {
      if (!authorized(req)) {
        status = 401;
        return sendJson(res, 401, { error: { message: 'Invalid API key', type: 'authentication_error' } });
      }
      status = 200;
      const ids = MODELS.length ? MODELS : ['gpt-6.3-astra'];
      return sendJson(res, 200, {
        object: 'list',
        data: ids.map((id) => ({ id, object: 'model', created: 1735689600, owned_by: 'astra-relay' })),
      });
    }

    if (req.method === 'POST' && PROXY_PATHS.has(u.pathname)) {
      if (!authorized(req)) {
        status = 401;
        return sendJson(res, 401, { error: { message: 'Invalid API key', type: 'authentication_error' } });
      }

      const raw = await readBody(req);
      let payload = null;
      try {
        payload = JSON.parse(raw.toString('utf8'));
      } catch {
        status = 400;
        return sendJson(res, 400, { error: { message: 'Request body must be valid JSON', type: 'invalid_request_error' } });
      }

      if (MODELS.length && payload && payload.model && !MODELS.includes(payload.model)) {
        status = 404;
        return sendJson(res, 404, {
          error: {
            message: `model "${payload.model}" is not available on this relay (available: ${MODELS.join(', ')})`,
            type: 'invalid_request_error',
            code: 'model_not_found',
          },
        });
      }

      const ac = new AbortController();
      res.on('close', () => {
        if (!res.writableEnded) ac.abort();
      });

      const upstreamRes = await fetch(upstreamUrl(u.pathname, u.search), {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${UPSTREAM_KEY}`,
          accept: req.headers.accept || '*/*',
        },
        body: raw,
        signal: ac.signal,
      });

      status = upstreamRes.status;
      const ctype = upstreamRes.headers.get('content-type') || 'application/json; charset=utf-8';
      const isSse = ctype.includes('text/event-stream');
      const headers = { 'content-type': ctype, 'cache-control': 'no-cache', ...CORS };
      if (isSse) headers['x-accel-buffering'] = 'no';
      res.writeHead(upstreamRes.status, headers);
      if (isSse) res.flushHeaders();
      if (upstreamRes.body) {
        for await (const chunk of upstreamRes.body) {
          res.write(chunk);
        }
      }
      res.end();
      note = `model=${payload?.model || '-'} stream=${isSse}`;
      return;
    }

    status = 404;
    return sendJson(res, 404, { error: { message: 'Not found', type: 'invalid_request_error' } });
  } catch (e) {
    if (e && e.name === 'AbortError') {
      status = 499;
      note = 'client closed';
    } else {
      status = 502;
      note = String((e && e.message) || e);
    }
    if (!res.headersSent) {
      sendJson(res, status, { error: { message: `upstream error: ${note}`, type: 'api_error' } });
    } else {
      try { res.end(); } catch {}
    }
  } finally {
    console.log(`[${new Date().toISOString()}] ${req.method} ${u.pathname} -> ${status} ${Date.now() - started}ms ${note}`);
  }
});

server.requestTimeout = 0;
server.headersTimeout = 0;
server.timeout = 0;
server.keepAliveTimeout = 65000;

server.listen(PORT, '0.0.0.0', () => {
  console.log(`[astra-relay] listening on :${PORT}, upstream=${UPSTREAM_BASE}, models=${MODELS.join(',') || '(all)'}`);
});
