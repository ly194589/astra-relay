import crypto from 'node:crypto';

const DEFAULT_BASE_URL = 'https://mpay.loyin.de5.net';
const MAX_CLOCK_SKEW_SEC = 300;
const NONCE_TTL_MS = 15 * 60 * 1000;

export class MpayError extends Error {
  constructor(message, { code = 'MPAY_ERROR', status = 0, response = null } = {}) {
    super(message);
    this.name = 'MpayError';
    this.code = code;
    this.status = status;
    this.response = response;
  }
}

function asBodyBytes(body = '') {
  if (Buffer.isBuffer(body)) return body;
  if (body instanceof Uint8Array) return Buffer.from(body);
  return Buffer.from(String(body ?? ''), 'utf8');
}

export function rfc3986(value) {
  return encodeURIComponent(String(value)).replace(/[!'()*]/g,
    (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
}

export function canonicalMpayQuery(searchParams) {
  const entries = [...searchParams.entries()];
  entries.sort(([ak, av], [bk, bv]) => ak === bk ? (av < bv ? -1 : av > bv ? 1 : 0) : (ak < bk ? -1 : 1));
  return entries.map(([key, value]) => `${rfc3986(key)}=${rfc3986(value)}`).join('&');
}

function requestUrl(url) {
  let parsed;
  try { parsed = url instanceof URL ? new URL(url.href) : new URL(String(url), 'http://mpay.local'); }
  catch { throw new TypeError('mPay 签名需要有效的绝对 URL'); }
  const pathname = parsed.pathname.replace(/\/+$/, '') || '/';
  return { parsed, pathname };
}

export function canonicalMpayRequest({ method, url, body = '', timestamp, nonce }) {
  const { parsed, pathname } = requestUrl(url);
  const bodyHash = crypto.createHash('sha256').update(asBodyBytes(body)).digest('hex');
  return [String(method).toUpperCase(), pathname, canonicalMpayQuery(parsed.searchParams), String(timestamp), String(nonce), bodyHash].join('\n');
}

export function signMpayRequest({ method, url, body = '', secret, timestamp = Math.floor(Date.now() / 1000), nonce = crypto.randomBytes(18).toString('base64url') }) {
  if (!secret) throw new TypeError('缺少 mPay 商户密钥');
  const ts = String(timestamp);
  const canonical = canonicalMpayRequest({ method, url, body, timestamp: ts, nonce });
  const signature = crypto.createHmac('sha256', String(secret)).update(canonical, 'utf8').digest('hex');
  return {
    'X-Mpay-Timestamp': ts,
    'X-Mpay-Nonce': String(nonce),
    'X-Mpay-Signature': signature,
  };
}

export class MpayNonceGuard {
  constructor({ ttlMs = NONCE_TTL_MS, maxEntries = 50000 } = {}) {
    this.ttlMs = ttlMs;
    this.maxEntries = maxEntries;
    this.seen = new Map();
  }

  accept(identity, nonce, now = Date.now()) {
    const cutoff = now - this.ttlMs;
    for (const [key, ts] of this.seen) {
      if (ts < cutoff) this.seen.delete(key);
    }
    const key = `${identity}\n${nonce}`;
    if (this.seen.has(key)) return false;
    if (this.seen.size >= this.maxEntries) return null;
    this.seen.set(key, now);
    return true;
  }
}

const defaultCallbackNonceGuard = new MpayNonceGuard();

function header(headers, name) {
  if (!headers) return '';
  if (typeof headers.get === 'function') return headers.get(name) || '';
  const target = name.toLowerCase();
  const key = Object.keys(headers).find((k) => k.toLowerCase() === target);
  const value = key ? headers[key] : '';
  return Array.isArray(value) ? String(value[0] || '') : String(value || '');
}

export function verifyMpayCallback({ url, headers, rawBody = '', secret, now = Date.now(), nonceGuard = defaultCallbackNonceGuard, identity = 'mpay' }) {
  const timestamp = header(headers, 'x-mpay-timestamp');
  const nonce = header(headers, 'x-mpay-nonce');
  const signature = header(headers, 'x-mpay-signature').toLowerCase();
  if (!secret) return { ok: false, code: 'MERCHANT_SECRET_MISSING' };
  if (!/^\d{1,12}$/.test(timestamp)) return { ok: false, code: 'TIMESTAMP_MISSING' };
  if (Math.abs(Math.floor(now / 1000) - Number(timestamp)) > MAX_CLOCK_SKEW_SEC) return { ok: false, code: 'TIMESTAMP_EXPIRED' };
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(nonce)) return { ok: false, code: 'NONCE_INVALID' };
  if (!/^[a-f0-9]{64}$/.test(signature)) return { ok: false, code: 'SIGNATURE_MISSING' };

  let expected;
  try {
    const canonical = canonicalMpayRequest({ method: 'POST', url, body: rawBody, timestamp, nonce });
    expected = crypto.createHmac('sha256', String(secret)).update(canonical, 'utf8').digest();
  } catch {
    return { ok: false, code: 'SIGNATURE_INVALID' };
  }
  const supplied = Buffer.from(signature, 'hex');
  if (supplied.length !== expected.length || !crypto.timingSafeEqual(supplied, expected)) {
    return { ok: false, code: 'SIGNATURE_INVALID' };
  }
  if (nonceGuard) {
    const accepted = nonceGuard.accept(identity, nonce, now);
    if (accepted === false) return { ok: false, code: 'NONCE_REPLAYED' };
    if (accepted === null) return { ok: false, code: 'NONCE_STORE_FULL' };
  }

  let payload = null;
  try { payload = JSON.parse(asBodyBytes(rawBody).toString('utf8')); }
  catch { return { ok: false, code: 'INVALID_JSON' }; }
  return { ok: true, payload };
}

function safeBaseUrl(value = DEFAULT_BASE_URL) {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    throw new TypeError('MPAY_BASE_URL 必须是无凭据、无查询参数的 HTTPS 地址');
  }
  url.pathname = url.pathname.replace(/\/+$/, '');
  return url;
}

export function mpayConfigFromEnv(env = process.env) {
  return {
    baseUrl: env.MPAY_BASE_URL || DEFAULT_BASE_URL,
    merchantKey: env.MPAY_MERCHANT_KEY || '',
    merchantSecret: env.MPAY_MERCHANT_SECRET || '',
    publicBaseUrl: env.PUBLIC_BASE_URL || '',
  };
}

export function createMpayClient({ baseUrl = DEFAULT_BASE_URL, merchantKey, merchantSecret, fetchImpl = globalThis.fetch, timeoutMs = 10000 } = {}) {
  const base = safeBaseUrl(baseUrl);
  if (!merchantKey || !merchantSecret) throw new MpayError('请在部署环境变量中配置 MPAY_MERCHANT_KEY 与 MPAY_MERCHANT_SECRET', { code: 'MPAY_CREDENTIALS_MISSING' });
  if (typeof fetchImpl !== 'function') throw new TypeError('当前 Node.js 环境不支持 fetch');

  async function request(method, pathname, body = '') {
    const url = new URL(pathname, base);
    const headers = {
      Accept: 'application/json',
      'X-Merchant-Key': String(merchantKey),
      ...signMpayRequest({ method, url: url.href, body, secret: merchantSecret }),
    };
    if (body) headers['Content-Type'] = 'application/json; charset=utf-8';
    let response;
    try {
      response = await fetchImpl(url, { method, headers, body: body || undefined, redirect: 'error', signal: AbortSignal.timeout(Math.max(1000, Number(timeoutMs) || 10000)) });
    } catch (error) {
      throw new MpayError(`mPay 请求失败：${error.message}`, { code: 'MPAY_NETWORK_ERROR' });
    }
    const text = await response.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch {}
    if (!response.ok || !json?.ok) {
      const code = json?.error?.code || json?.code || 'MPAY_REQUEST_FAILED';
      const message = json?.error?.message || json?.message || `mPay 返回 HTTP ${response.status}`;
      throw new MpayError(message, { code, status: response.status, response: json || text.slice(0, 1000) });
    }
    return json.data;
  }

  return {
    createOrder({ outTradeNo, amount, channel, notifyUrl, attach, returnUrl, expiresIn } = {}) {
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(String(outTradeNo || ''))) throw new TypeError('outTradeNo 格式无效');
      if (!/^(?:0|[1-9]\d{0,5}|1000000)\.\d{2}$/.test(String(amount || '')) || Number(amount) < 0.01 || Number(amount) > 1000000) {
        throw new TypeError('amount 必须是 0.01 至 1000000.00 的两位小数字符串');
      }
      if (![1, 2].includes(Number(channel))) throw new TypeError('channel 必须为 1（微信）或 2（支付宝）');
      const notify = new URL(String(notifyUrl || ''));
      if (notify.protocol !== 'https:' || notify.username || notify.password) throw new TypeError('notifyUrl 必须使用 HTTPS');
      const payload = { outTradeNo: String(outTradeNo), amount: String(amount), channel: Number(channel), notifyUrl: notify.href };
      if (attach != null && String(attach)) {
        if (String(attach).length > 200) throw new TypeError('attach 不能超过 200 个字符');
        payload.attach = String(attach);
      }
      if (returnUrl) {
        const ret = new URL(String(returnUrl));
        if (ret.protocol !== 'https:' || ret.username || ret.password) throw new TypeError('returnUrl 必须使用 HTTPS');
        payload.returnUrl = ret.href;
      }
      if (expiresIn != null) {
        const n = Number(expiresIn);
        if (!Number.isInteger(n) || n < 60 || n > 3600) throw new TypeError('expiresIn 必须在 60 至 3600 秒之间');
        payload.expiresIn = n;
      }
      const rawBody = JSON.stringify(payload);
      return request('POST', '/api/merchant/orders', rawBody);
    },
    getOrder(orderNo) {
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(String(orderNo || ''))) throw new TypeError('orderNo 格式无效');
      return request('GET', `/api/merchant/orders/${encodeURIComponent(orderNo)}`);
    },
    closeOrder(orderNo) {
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(String(orderNo || ''))) throw new TypeError('orderNo 格式无效');
      return request('POST', `/api/merchant/orders/${encodeURIComponent(orderNo)}/close`);
    },
  };
}

export function createMpayNotifyUrl(publicBaseUrl, pathname = '/mpay/notify') {
  if (!publicBaseUrl) throw new TypeError('请配置 PUBLIC_BASE_URL');
  const base = new URL(publicBaseUrl);
  if (base.protocol !== 'https:' || base.username || base.password || base.search || base.hash) {
    throw new TypeError('PUBLIC_BASE_URL 必须是无凭据、无查询参数的 HTTPS 地址');
  }
  const normalizedPath = `/${String(pathname).split('/').filter(Boolean).join('/')}`;
  return new URL(normalizedPath, base).href;
}
