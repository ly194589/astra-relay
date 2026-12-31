import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  canonicalMpayRequest,
  canonicalMpayQuery,
  createMpayClient,
  createMpayNotifyUrl,
  MpayError,
  MpayNonceGuard,
  rfc3986,
  signMpayRequest,
  verifyMpayCallback,
} from '../mpay.js';

test('canonical mPay request sorts and RFC3986-encodes query params and hashes raw bytes', () => {
  assert.equal(rfc3986("a!'()* b"), 'a%21%27%28%29%2A%20b');
  assert.equal(canonicalMpayQuery(new URLSearchParams('z=2&a=hello+world&a=!*')), 'a=%21%2A&a=hello%20world&z=2');
  const raw = '{ "n": 1 }';
  const hash = crypto.createHash('sha256').update(raw).digest('hex');
  assert.equal(canonicalMpayRequest({ method: 'post', url: 'https://mpay.example/api/orders/?z=2&a=1', body: raw, timestamp: 123, nonce: 'abcdefghijklmnop' }),
    `POST\n/api/orders\na=1&z=2\n123\nabcdefghijklmnop\n${hash}`);
});

test('signs and verifies callback using original raw request body', () => {
  const secret = 'test-secret';
  const rawBody = Buffer.from('{"event":"order.paid", "amount":"19.00"}', 'utf8');
  const url = 'https://app.example/mpay/notify?tenant=a%20b';
  const headers = signMpayRequest({ method: 'POST', url, body: rawBody, secret, timestamp: 1700000000, nonce: 'nonce_1234567890abc' });
  const guard = new MpayNonceGuard();
  const verified = verifyMpayCallback({ url: '/mpay/notify?tenant=a%20b', headers, rawBody, secret, now: 1700000000000, nonceGuard: guard, identity: 'merchant-a' });
  assert.deepEqual(verified, { ok: true, payload: { event: 'order.paid', amount: '19.00' } });
  assert.deepEqual(verifyMpayCallback({ url: '/mpay/notify?tenant=a%20b', headers, rawBody, secret, now: 1700000000000, nonceGuard: guard, identity: 'merchant-a' }), { ok: false, code: 'NONCE_REPLAYED' });
  assert.equal(verifyMpayCallback({ url: '/mpay/notify?tenant=a%20b', headers, rawBody: Buffer.from(rawBody.toString() + ' '), secret, now: 1700000000000, nonceGuard: new MpayNonceGuard() }).code, 'SIGNATURE_INVALID');
});

test('rejects stale, malformed, and invalid callbacks', () => {
  const secret = 'secret';
  const url = 'https://app.example/mpay/notify';
  const rawBody = '{"event":"order.paid"}';
  const valid = signMpayRequest({ method: 'POST', url, body: rawBody, secret, timestamp: 1000, nonce: 'abcdefghijklmnop' });
  assert.equal(verifyMpayCallback({ url, headers: valid, rawBody, secret, now: 2000000 }).code, 'TIMESTAMP_EXPIRED');
  assert.equal(verifyMpayCallback({ url, headers: { ...valid, 'X-Mpay-Nonce': 'short' }, rawBody, secret, now: 1000000 }).code, 'NONCE_INVALID');
  assert.equal(verifyMpayCallback({ url, headers: valid, rawBody: 'not json', secret, now: 1000000, nonceGuard: new MpayNonceGuard() }).code, 'SIGNATURE_INVALID');
  const tinyGuard = new MpayNonceGuard({ maxEntries: 1 });
  assert.equal(tinyGuard.accept('merchant', 'abcdefghijklmnop', 1000), true);
  assert.equal(tinyGuard.accept('merchant', 'qrstuvwxyzABCDEF', 1001), null);
});

test('create order signs exact JSON and returns provider order data', async () => {
  let captured;
  const client = createMpayClient({
    baseUrl: 'https://mpay.example/',
    merchantKey: 'merchant-key',
    merchantSecret: 'merchant-secret',
    fetchImpl: async (url, init) => {
      captured = { url: url.href, init };
      return new Response(JSON.stringify({ ok: true, data: { orderNo: 'MP123', state: 'pending', amount: '19.00' } }), { status: 201, headers: { 'content-type': 'application/json' } });
    },
  });
  const order = await client.createOrder({ outTradeNo: 'topup_abc_1', amount: '19.00', channel: 2, notifyUrl: 'https://app.example/mpay/notify', attach: 'user=abc', expiresIn: 600 });
  assert.equal(order.orderNo, 'MP123');
  assert.equal(captured.url, 'https://mpay.example/api/merchant/orders');
  assert.equal(captured.init.redirect, 'error');
  assert.equal(captured.init.headers['X-Merchant-Key'], 'merchant-key');
  const guard = new MpayNonceGuard();
  const verify = verifyMpayCallback({ url: captured.url, headers: captured.init.headers, rawBody: captured.init.body, secret: 'merchant-secret', now: Date.now(), nonceGuard: guard });
  assert.equal(verify.ok, true);
  assert.deepEqual(verify.payload, { outTradeNo: 'topup_abc_1', amount: '19.00', channel: 2, notifyUrl: 'https://app.example/mpay/notify', attach: 'user=abc', expiresIn: 600 });
});

test('validates order input and surfaces provider errors safely', async () => {
  const client = createMpayClient({ baseUrl: 'https://mpay.example', merchantKey: 'k', merchantSecret: 's', fetchImpl: async () => new Response(JSON.stringify({ ok: false, error: { code: 'OUT_TRADE_NO_CONFLICT', message: 'conflict' } }), { status: 409 }) });
  assert.throws(() => client.createOrder({ outTradeNo: 'x', amount: '19', channel: 2, notifyUrl: 'https://app.example/mpay/notify' }), TypeError);
  assert.throws(() => client.createOrder({ outTradeNo: 'x', amount: '19.00', channel: 2, notifyUrl: 'http://app.example/mpay/notify' }), TypeError);
  await assert.rejects(client.createOrder({ outTradeNo: 'x', amount: '19.00', channel: 2, notifyUrl: 'https://app.example/mpay/notify' }), (err) => err instanceof MpayError && err.status === 409 && err.code === 'OUT_TRADE_NO_CONFLICT');
  assert.throws(() => createMpayClient({ baseUrl: 'http://mpay.example', merchantKey: 'k', merchantSecret: 's' }), TypeError);
});

test('bounds mPay requests with an abort signal', async () => {
  let signal;
  const client = createMpayClient({
    baseUrl: 'https://mpay.example', merchantKey: 'k', merchantSecret: 's', timeoutMs: 1500,
    fetchImpl: async (_url, init) => { signal = init.signal; throw new Error('network down'); },
  });
  await assert.rejects(client.getOrder('order_1'), (error) => error instanceof MpayError && error.code === 'MPAY_NETWORK_ERROR');
  assert.ok(signal instanceof AbortSignal);
  assert.equal(signal.aborted, false);
});

test('builds callback URL from public HTTPS origin', () => {
  assert.equal(createMpayNotifyUrl('https://relay.example/base/'), 'https://relay.example/mpay/notify');
  assert.throws(() => createMpayNotifyUrl('http://relay.example'), TypeError);
});
