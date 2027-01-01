import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import tls from 'node:tls';
import https from 'node:https';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';
import { signMpayRequest } from '../mpay.js';

const certUrl = new URL('./smtp-fixtures/localhost-cert.pem', import.meta.url);
const tlsCredentials = {
  key: fs.readFileSync(new URL('./smtp-fixtures/localhost-key.pem', import.meta.url)),
  cert: fs.readFileSync(certUrl),
};

async function listen(t, server) {
  const sockets = new Set();
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('error', () => {});
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => {
    for (const socket of sockets) socket.destroy();
    return new Promise((resolve) => server.close(resolve));
  });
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

async function startSmtp(t) {
  const messages = [];
  const server = tls.createServer(tlsCredentials, (socket) => {
    let pending = '';
    let data = null;
    socket.on('error', () => {});
    socket.write('220 localhost test SMTP\r\n');
    socket.on('data', (chunk) => {
      pending += chunk.toString('utf8');
      for (let end; (end = pending.indexOf('\r\n')) >= 0;) {
        const line = pending.slice(0, end);
        pending = pending.slice(end + 2);
        if (data) {
          if (line === '.') {
            messages.push(data.join('\r\n'));
            data = null;
            socket.write('250 queued\r\n');
          } else data.push(line);
          continue;
        }
        if (line.startsWith('EHLO ')) socket.write('250-localhost\r\n250 OK\r\n');
        else if (line.startsWith('MAIL FROM:') || line.startsWith('RCPT TO:')) socket.write('250 OK\r\n');
        else if (line === 'DATA') { data = []; socket.write('354 send data\r\n'); }
        else if (line === 'QUIT') socket.end('221 goodbye\r\n');
        else socket.write('500 unexpected command\r\n');
      }
    });
  });
  const port = await listen(t, server);
  return { port, messages };
}

async function startMpay(t) {
  const orders = [];
  const paidOrders = new Map();
  const server = https.createServer(tlsCredentials, (req, res) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      if (req.method === 'GET' && req.url.startsWith('/api/merchant/orders/')) {
        const orderNo = decodeURIComponent(req.url.slice('/api/merchant/orders/'.length));
        const index = orders.findIndex((_, i) => `MPTEST${i + 1}` === orderNo);
        if (index < 0) {
          res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: { code: 'ORDER_NOT_FOUND', message: 'not found' } }));
          return;
        }
        const request = orders[index];
        const paid = paidOrders.get(orderNo);
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true, data: {
          orderNo, outTradeNo: request.outTradeNo, amount: request.amount, channel: request.channel,
          state: paid ? 'paid' : 'pending', paidAt: paid ? paid.paidAt : null,
        } }));
        return;
      }
      if (req.method !== 'POST' || req.url !== '/api/merchant/orders') {
        res.writeHead(404).end();
        return;
      }
      const request = JSON.parse(raw);
      orders.push(request);
      const orderNo = `MPTEST${orders.length}`;
      res.writeHead(201, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, data: {
        orderNo, outTradeNo: request.outTradeNo, amount: request.amount, channel: request.channel,
        state: 'pending', payPath: `/pay/${orderNo}`, expiresAt: Math.floor(Date.now() / 1000) + 600,
      } }));
    });
  });
  const port = await listen(t, server);
  return { port, orders, markPaid(orderNo, paidAt = Math.floor(Date.now() / 1000)) { paidOrders.set(orderNo, { paidAt }); } };
}

async function waitForServer(child, url) {
  const deadline = Date.now() + 12_000;
  let lastError;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`application exited early with ${child.exitCode}`);
    try {
      await fetch(`${url}/admin/api/state`, { signal: AbortSignal.timeout(500) });
      return;
    } catch (error) { lastError = error; await new Promise((resolve) => setTimeout(resolve, 100)); }
  }
  throw new Error(`application did not start: ${lastError?.message || 'timeout'}`);
}

async function postJson(url, body, headers = {}) {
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

test('email verification registers one account and signed mPay callbacks credit it once', async (t) => {
  const smtp = await startSmtp(t);
  const mpay = await startMpay(t);
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'astra-server-growth-'));
  const root = fileURLToPath(new URL('../', import.meta.url));
  const appPort = await reservePort();
  const app = `http://127.0.0.1:${appPort}`;
  const adminPassword = 'integration-admin-password';
  const merchantSecret = 'integration-mpay-secret';
  const child = spawn(process.execPath, ['server.js'], {
    cwd: root,
    stdio: 'ignore',
    env: {
      ...process.env,
      PORT: String(appPort),
      DATA_DIR: dataDir,
      ADMIN_PASSWORD: adminPassword,
      TRUST_PROXY: 'true',
      SMTP_HOST: 'localhost',
      SMTP_PORT: String(smtp.port),
      SMTP_SECURE: 'true',
      SMTP_FROM: 'no-reply@example.test',
      MPAY_BASE_URL: `https://localhost:${mpay.port}`,
      MPAY_MERCHANT_KEY: 'integration-merchant-key',
      MPAY_MERCHANT_SECRET: merchantSecret,
      PUBLIC_BASE_URL: 'https://relay.example.test',
      SSO_SECRET: 'integration-sso-secret',
      NODE_EXTRA_CA_CERTS: fileURLToPath(certUrl),
    },
  });
  t.after(async () => {
    if (child.exitCode === null) {
      const exited = new Promise((resolve) => child.once('exit', resolve));
      child.kill();
      await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 2000))]);
    }
    const resolvedTemp = path.resolve(dataDir);
    assert.ok(resolvedTemp.startsWith(path.resolve(os.tmpdir()) + path.sep), 'temporary data directory must stay under the OS temp directory');
    fs.rmSync(resolvedTemp, { recursive: true, force: true });
  });
  await waitForServer(child, app);

  const email = 'growth-integration@example.test';
  const sent = await postJson(`${app}/account/api/verification/email/send`, { email });
  assert.equal(sent.response.status, 200, sent.text);
  assert.equal(smtp.messages.length, 1);
  const encodedBody = smtp.messages[0].split(/\r?\n/).slice(smtp.messages[0].split(/\r?\n/).indexOf('') + 1).filter(Boolean).join('');
  const mailText = Buffer.from(encodedBody, 'base64').toString('utf8');
  const code = /你的验证码是 (\d{6})/.exec(mailText)?.[1];
  assert.ok(code, 'SMTP should receive a six-digit verification code');

  const confirmed = await postJson(`${app}/account/api/verification/email/confirm`, { email, code });
  assert.equal(confirmed.response.status, 200, confirmed.text);
  const verificationCookie = confirmed.response.headers.get('set-cookie');
  assert.match(verificationCookie || '', /^astra_email_verify=/);
  assert.match(verificationCookie || '', /HttpOnly/);
  assert.match(verificationCookie || '', /SameSite=Strict/);
  assert.match(verificationCookie || '', /Path=\/account\/api/);
  const rawCookie = verificationCookie.split(';')[0];

  const registration = { username: 'growth-user', password: 'valid-test-password', email, deviceId: 'integration-device-0001' };
  const withoutCredential = await postJson(`${app}/account/api/register`, registration);
  assert.equal(withoutCredential.response.status, 403, withoutCredential.text);
  const registered = await postJson(`${app}/account/api/register`, registration, { cookie: rawCookie });
  assert.equal(registered.response.status, 200, registered.text);
  assert.match(registered.response.headers.get('set-cookie') || '', /Max-Age=0/);
  const replayRegistration = await postJson(`${app}/account/api/register`, { ...registration, username: 'growth-user-2' }, { cookie: rawCookie });
  assert.equal(replayRegistration.response.status, 403, replayRegistration.text);

  const adminHeaders = { 'x-admin-key': adminPassword };
  const listed = await fetch(`${app}/admin/api/accounts`, { headers: adminHeaders });
  assert.equal(listed.status, 200);
  const listPayload = await listed.json();
  const user = listPayload.users.find((entry) => entry.username === 'growth-user');
  assert.ok(user);
  assert.equal(user.emailVerified, true);
  assert.equal(user.wallet.available, 1);
  assert.equal(user.wallet.pending, 2);

  const approved = await postJson(`${app}/admin/api/account/status`, { userId: user.id, status: 'active' }, adminHeaders);
  assert.equal(approved.response.status, 200, approved.text);
  const login = await postJson(`${app}/account/api/login`, { username: 'growth-user', password: 'valid-test-password' });
  assert.equal(login.response.status, 200, login.text);
  const accountCookie = login.response.headers.get('set-cookie')?.split(';')[0];
  assert.ok(accountCookie?.startsWith('astra_session='));
  const accountHeaders = { cookie: accountCookie };

  const recharge = await postJson(`${app}/account/api/recharge`, { amount: '10.00', channel: 1 }, accountHeaders);
  assert.equal(recharge.response.status, 200, recharge.text);
  assert.equal(mpay.orders.length, 1);
  assert.equal(recharge.json.amount, '10.00');
  assert.match(recharge.json.paymentUrl, new RegExp(`^https://localhost:${mpay.port}/pay/MPTEST1$`));
  const reused = await postJson(`${app}/account/api/recharge`, { amount: '10.00', channel: 1 }, accountHeaders);
  assert.equal(reused.response.status, 200, reused.text);
  assert.equal(reused.json.reused, true);
  assert.equal(mpay.orders.length, 1, 'same user should reuse the open provider order');

  const callbackBody = JSON.stringify({
    event: 'order.paid', orderNo: recharge.json.orderNo, outTradeNo: recharge.json.outTradeNo,
    channel: 1, amount: '10.00', reallyAmount: '10.00', paidAt: Math.floor(Date.now() / 1000), attach: user.id,
  });
  const callbackUrl = `${app}/mpay/notify`;
  const callbackHeaders = (nonce, body = callbackBody) => ({
    ...signMpayRequest({ method: 'POST', url: callbackUrl, body, secret: merchantSecret, nonce }),
    'x-mpay-event': 'order.paid', 'x-mpay-order-no': recharge.json.orderNo,
    'content-type': 'application/json',
  });
  const paid = await fetch(callbackUrl, { method: 'POST', headers: callbackHeaders('integrationnonce0001'), body: callbackBody });
  const paidText = await paid.text();
  assert.equal(paid.status, 200, paidText);
  assert.equal(paidText, 'success');
  const duplicate = await fetch(callbackUrl, { method: 'POST', headers: callbackHeaders('integrationnonce0002'), body: callbackBody });
  const duplicateText = await duplicate.text();
  assert.equal(duplicate.status, 200, duplicateText);
  assert.equal(duplicateText, 'success');

  const underpaidBody = JSON.stringify({
    event: 'order.paid', orderNo: recharge.json.orderNo, outTradeNo: recharge.json.outTradeNo,
    channel: 1, amount: '10.00', reallyAmount: '9.99', paidAt: Math.floor(Date.now() / 1000), attach: user.id,
  });
  const underpaid = await fetch(callbackUrl, { method: 'POST', headers: callbackHeaders('integrationnonce0003', underpaidBody), body: underpaidBody });
  assert.equal(underpaid.status, 409, await underpaid.text());

  const growth = await fetch(`${app}/admin/api/growth`, { headers: adminHeaders });
  assert.equal(growth.status, 200);
  const growthPayload = await growth.json();
  const wallet = growthPayload.accounts.find((entry) => entry.userId === user.id).wallet;
  assert.equal(wallet.available, 11);
  assert.equal(wallet.pending, 2, 'non-invited payer gets no recharge rebate');
  const order = growthPayload.orders.find((entry) => entry.outTradeNo === recharge.json.outTradeNo);
  assert.equal(order.state, 'paid');

  const extractMailCode = (message) => {
    const lines = message.split(/\r?\n/);
    const body = lines.slice(lines.indexOf('') + 1).filter(Boolean).join('');
    const text = Buffer.from(body, 'base64').toString('utf8');
    return /验证码是 (\d{6})/.exec(text)?.[1] || /验证码是(\d{6})/.exec(text)?.[1];
  };

  const adminLogin = await postJson(`${app}/account/api/login`, { username: 'admin', password: adminPassword });
  assert.equal(adminLogin.response.status, 200, adminLogin.text);
  assert.equal(adminLogin.json.user.emailVerified, false);
  assert.equal(adminLogin.json.user.isAdmin, true);
  const adminCookie = adminLogin.response.headers.get('set-cookie')?.split(';')[0];
  assert.ok(adminCookie?.startsWith('astra_session='));

  const adminEnter = await postJson(`${app}/account/api/admin/enter`, {}, { cookie: adminCookie });
  assert.equal(adminEnter.response.status, 200, adminEnter.text);
  assert.equal(adminEnter.json.redirect, '/admin');
  const adminSessionSetCookie = adminEnter.response.headers.get('set-cookie') || '';
  assert.match(adminSessionSetCookie, /^astra_admin=/);
  assert.match(adminSessionSetCookie, /HttpOnly/);
  assert.match(adminSessionSetCookie, /SameSite=Strict/);
  const adminSessionCookie = adminSessionSetCookie.split(';')[0];
  const adminStateByEnter = await fetch(`${app}/admin/api/state`, { headers: { cookie: `${adminCookie}; ${adminSessionCookie}` } });
  assert.equal(adminStateByEnter.status, 200);
  const nonAdminEnter = await postJson(`${app}/account/api/admin/enter`, {}, accountHeaders);
  assert.equal(nonAdminEnter.response.status, 403, nonAdminEnter.text);

  const unauthenticatedBind = await postJson(`${app}/account/api/email/send`, { email: 'admin-bind@example.test' });
  assert.equal(unauthenticatedBind.response.status, 401, unauthenticatedBind.text);

  const firstAdminEmail = 'admin-bind@example.test';
  const bindSend = await postJson(`${app}/account/api/email/send`, { email: firstAdminEmail }, { cookie: adminCookie, 'x-forwarded-for': '10.9.0.1' });
  assert.equal(bindSend.response.status, 200, bindSend.text);
  assert.equal(smtp.messages.length, 2);
  const bindCode = extractMailCode(smtp.messages[1]);
  assert.match(bindCode || '', /^\d{6}$/);
  const wrongBindCode = bindCode === '000000' ? '111111' : '000000';
  const badBindConfirm = await postJson(`${app}/account/api/email/confirm`, { email: firstAdminEmail, code: wrongBindCode }, { cookie: adminCookie, 'x-forwarded-for': '10.9.0.1' });
  assert.equal(badBindConfirm.response.status, 400, badBindConfirm.text);
  const bindConfirm = await postJson(`${app}/account/api/email/confirm`, { email: firstAdminEmail, code: bindCode }, { cookie: adminCookie, 'x-forwarded-for': '10.9.0.1' });
  assert.equal(bindConfirm.response.status, 200, bindConfirm.text);
  assert.equal(bindConfirm.json.user.email, firstAdminEmail);
  assert.equal(bindConfirm.json.user.emailVerified, true);
  const adminMe = await fetch(`${app}/account/api/me`, { headers: { cookie: adminCookie } });
  const adminMePayload = await adminMe.json();
  assert.equal(adminMePayload.user.email, firstAdminEmail);
  assert.equal(adminMePayload.user.emailVerified, true);

  const adminRecharge = await postJson(`${app}/account/api/recharge`, { amount: '20.00', channel: 2 }, { cookie: adminCookie });
  assert.equal(adminRecharge.response.status, 200, adminRecharge.text);
  assert.equal(adminRecharge.json.amount, '20.00');

  // 支付回调丢失时，订单状态查询应主动向 mPay 对账并只补记一次余额。
  mpay.markPaid(adminRecharge.json.orderNo);
  const reconcileStatus = await fetch(`${app}/account/api/recharge/status?outTradeNo=${encodeURIComponent(adminRecharge.json.outTradeNo)}`, { headers: { cookie: adminCookie } });
  const reconcilePayload = await reconcileStatus.json();
  assert.equal(reconcileStatus.status, 200, JSON.stringify(reconcilePayload));
  assert.equal(reconcilePayload.order.state, 'paid');
  assert.ok(reconcilePayload.order.paidAt > 0);
  const adminWalletAfterReconcile = await fetch(`${app}/account/api/growth`, { headers: { cookie: adminCookie } });
  const adminWalletPayload = await adminWalletAfterReconcile.json();
  assert.equal(adminWalletPayload.wallet.available, 20);
  assert.equal(adminWalletPayload.wallet.pending, 0);
  const confirmAgain = await fetch(`${app}/account/api/recharge/status?outTradeNo=${encodeURIComponent(adminRecharge.json.outTradeNo)}`, { headers: { cookie: adminCookie } });
  assert.equal((await confirmAgain.json()).order.state, 'paid');
  const adminWalletAgain = await fetch(`${app}/account/api/growth`, { headers: { cookie: adminCookie } });
  assert.equal((await adminWalletAgain.json()).wallet.available, 20);

  // AICLAW ID 首次登录的新账号：带邀请 Cookie 自动归因，验证邮箱后补发注册奖励。
  const inviterGrowthResp = await fetch(`${app}/account/api/growth`, { headers: { cookie: accountCookie } });
  const inviterGrowth = await inviterGrowthResp.json();
  assert.equal(inviterGrowthResp.status, 200, JSON.stringify(inviterGrowth));
  const ssoUid = 'sso-user-integration-01';
  const ssoPayload = Buffer.from(JSON.stringify({ uid: ssoUid, u: 'sso-new-user', iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 3600 })).toString('base64url');
  const ssoCookie = `aiclaw_sso=${ssoPayload}.${crypto.createHmac('sha256', 'integration-sso-secret').update(ssoPayload).digest('base64url')}`;
  const ssoMe = await fetch(`${app}/account/api/me`, {
    headers: { cookie: `${ssoCookie}; astra_ref=${inviterGrowth.invite.code}`, 'x-forwarded-for': '10.20.0.1', 'x-device-id': 'sso-integration-device-01' },
  });
  const ssoMePayload = await ssoMe.json();
  assert.equal(ssoMe.status, 401, JSON.stringify(ssoMePayload));
  assert.match(ssoMePayload.error.message, /等待管理员审核/);
  const accountsPending = await (await fetch(`${app}/admin/api/accounts`, { headers: adminHeaders })).json();
  const ssoPendingUser = accountsPending.users.find((entry) => entry.username === 'ssonewuser');
  assert.ok(ssoPendingUser);
  assert.equal(ssoPendingUser.status, 'pending');
  const ssoApproved = await postJson(`${app}/admin/api/account/status`, { userId: ssoPendingUser.id, status: 'active' }, adminHeaders);
  assert.equal(ssoApproved.response.status, 200, ssoApproved.text);
  const ssoMeAfterApprove = await fetch(`${app}/account/api/me`, {
    headers: { cookie: `${ssoCookie}; astra_ref=${inviterGrowth.invite.code}`, 'x-forwarded-for': '10.20.0.1', 'x-device-id': 'sso-integration-device-01' },
  });
  const ssoMeAfterApprovePayload = await ssoMeAfterApprove.json();
  assert.equal(ssoMeAfterApprove.status, 200, JSON.stringify(ssoMeAfterApprovePayload));
  assert.equal(ssoMeAfterApprovePayload.user.username, 'ssonewuser');
  assert.equal(ssoMeAfterApprovePayload.user.emailVerified, false);
  const ssoSetCookies = ssoMeAfterApprove.headers.getSetCookie();
  const ssoSession = ssoSetCookies.find((value) => value.startsWith('astra_session='))?.split(';')[0];
  assert.ok(ssoSession, 'SSO login should set astra_session after approval');
  assert.ok(ssoSetCookies.some((value) => value.startsWith('astra_ref=') && /Max-Age=0/.test(value)), 'invite cookie should be cleared after attribution');
  const ssoGrowthBefore = await (await fetch(`${app}/account/api/growth`, { headers: { cookie: ssoSession } })).json();
  assert.equal(ssoGrowthBefore.wallet.available, 0);
  assert.equal(ssoGrowthBefore.wallet.pending, 0);
  assert.equal(ssoGrowthBefore.invite.invitedBy, user.id);
  const ssoEmail = 'sso-new-user@example.test';
  const ssoMailCount = smtp.messages.length;
  const ssoBindSend = await postJson(`${app}/account/api/email/send`, { email: ssoEmail }, { cookie: ssoSession, 'x-forwarded-for': '10.20.0.1', 'x-device-id': 'sso-integration-device-01' });
  assert.equal(ssoBindSend.response.status, 200, ssoBindSend.text);
  assert.equal(smtp.messages.length, ssoMailCount + 1);
  const ssoBindCode = extractMailCode(smtp.messages[ssoMailCount]);
  const ssoBindConfirm = await postJson(`${app}/account/api/email/confirm`, { email: ssoEmail, code: ssoBindCode }, { cookie: ssoSession, 'x-forwarded-for': '10.20.0.1', 'x-device-id': 'sso-integration-device-01' });
  assert.equal(ssoBindConfirm.response.status, 200, ssoBindConfirm.text);
  const ssoGrowthAfter = await (await fetch(`${app}/account/api/growth`, { headers: { cookie: ssoSession } })).json();
  assert.equal(ssoGrowthAfter.wallet.available, 1);
  assert.equal(ssoGrowthAfter.wallet.pending, 2);
  assert.equal(ssoGrowthAfter.invite.invitedBy, user.id);

  // 被邀请人充值：本人只到账本金，邀请人获得首充 15% 返利（7 天后可用）。
  const ssoRecharge = await postJson(`${app}/account/api/recharge`, { amount: '5.00', channel: 1 }, { cookie: ssoSession });
  assert.equal(ssoRecharge.response.status, 200, ssoRecharge.text);
  mpay.markPaid(ssoRecharge.json.orderNo);
  const ssoRechargeStatus = await fetch(`${app}/account/api/recharge/status?outTradeNo=${encodeURIComponent(ssoRecharge.json.outTradeNo)}`, { headers: { cookie: ssoSession } });
  assert.equal((await ssoRechargeStatus.json()).order.state, 'paid');
  const ssoGrowthAfterRecharge = await (await fetch(`${app}/account/api/growth`, { headers: { cookie: ssoSession } })).json();
  assert.equal(ssoGrowthAfterRecharge.wallet.available, 6);
  assert.equal(ssoGrowthAfterRecharge.wallet.pending, 2);
  assert.equal(ssoGrowthAfterRecharge.rewards.some((r) => r.kind === 'rebate'), false);
  const inviterGrowthAfterRecharge = await (await fetch(`${app}/account/api/growth`, { headers: { cookie: accountCookie } })).json();
  assert.equal(inviterGrowthAfterRecharge.wallet.available, 11);
  assert.equal(inviterGrowthAfterRecharge.wallet.pending, 2.75);
  assert.ok(inviterGrowthAfterRecharge.rewards.some((r) => r.kind === 'rebate' && /好友首次充值返利 15%/.test(r.title) && r.amount === 0.75));

  const duplicateEmailSend = await postJson(`${app}/account/api/email/send`, { email: 'growth-integration@example.test' }, { cookie: adminCookie, 'x-forwarded-for': '10.9.0.3' });
  assert.equal(duplicateEmailSend.response.status, 409, duplicateEmailSend.text);

  const secondAdminEmail = 'admin-new@example.test';
  const changeSend = await postJson(`${app}/account/api/email/send`, { email: secondAdminEmail }, { cookie: adminCookie, 'x-forwarded-for': '10.9.0.2' });
  assert.equal(changeSend.response.status, 200, changeSend.text);
  assert.equal(smtp.messages.length, 4);
  const changeCode = extractMailCode(smtp.messages[3]);
  assert.match(changeCode || '', /^\d{6}$/);
  const changeConfirm = await postJson(`${app}/account/api/email/confirm`, { email: secondAdminEmail, code: changeCode }, { cookie: adminCookie, 'x-forwarded-for': '10.9.0.2' });
  assert.equal(changeConfirm.response.status, 200, changeConfirm.text);
  assert.equal(changeConfirm.json.user.email, secondAdminEmail);
  assert.equal(changeConfirm.json.user.emailVerified, true);
  assert.match(changeConfirm.json.message, /更换/);

  const currencySwitch = await postJson(`${app}/admin/api/pricing/save`, { currency: 'USD' }, adminHeaders);
  assert.equal(currencySwitch.response.status, 409, currencySwitch.text);
  assert.match(currencySwitch.json.error.message, /CNY 奖励金/);
  const deleteAdminAccount = await postJson(`${app}/admin/api/account/delete`, { userId: listPayload.users.find((entry) => entry.username === 'admin').id }, adminHeaders);
  assert.equal(deleteAdminAccount.response.status, 400, deleteAdminAccount.text);
  assert.match(deleteAdminAccount.json.error.message, /管理员账户不可删除/);
  const deleteFundedAccount = await postJson(`${app}/admin/api/account/delete`, { userId: user.id }, adminHeaders);
  assert.equal(deleteFundedAccount.response.status, 200, deleteFundedAccount.text);
  assert.ok(!deleteFundedAccount.json.users.some((entry) => entry.id === user.id));
  const accountsAfterDelete = await fetch(`${app}/admin/api/accounts`, { headers: adminHeaders });
  const accountsAfterDeletePayload = await accountsAfterDelete.json();
  assert.ok(!accountsAfterDeletePayload.users.some((entry) => entry.id === user.id));
  const growthAfterDelete = await fetch(`${app}/admin/api/growth`, { headers: adminHeaders });
  const growthAfterDeletePayload = await growthAfterDelete.json();
  assert.ok(!growthAfterDeletePayload.accounts.some((entry) => entry.userId === user.id));
  assert.ok(!growthAfterDeletePayload.orders.some((entry) => entry.userId === user.id));
  const meAfterDelete = await fetch(`${app}/account/api/me`, { headers: accountHeaders });
  assert.equal(meAfterDelete.status, 401);
});
