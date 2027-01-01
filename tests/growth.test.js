import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { GrowthStore, hashGrowthIdentity } from '../growth.js';

function fixture(options = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'astra-growth-'));
  let now = 1_800_000_000_000;
  const store = new GrowthStore(path.join(directory, 'growth.json'), { now: () => now, ...options });
  return { store, directory, advance(ms) { now += ms; }, now: () => now };
}
function identity(ip, device) { return { ipHash: hashGrowthIdentity(ip), deviceHash: hashGrowthIdentity(device) }; }

test('signup reward is paid in three installments and expires 14 days after each installment', () => {
  const f = fixture();
  const { store } = f;
  assert.equal(store.grantSignup('u1', identity('203.0.113.1', 'device-001')), true);
  assert.equal(store.summary('u1').wallet.available, 1);
  assert.equal(store.summary('u1').wallet.pending, 2);
  f.advance(3 * 86400000);
  assert.equal(store.summary('u1').wallet.available, 2);
  f.advance(4 * 86400000);
  assert.equal(store.summary('u1').wallet.available, 3);
  f.advance(8 * 86400000);
  assert.equal(store.summary('u1').wallet.available, 2);
  fs.rmSync(f.directory, { recursive: true, force: true });
});

test('same IP or device cannot claim signup and first-call rewards for a second account', () => {
  const f = fixture();
  const { store } = f;
  assert.equal(store.grantSignup('u1', identity('203.0.113.2', 'device-002')), true);
  assert.equal(store.grantSignup('u2', identity('203.0.113.2', 'device-other')), false);
  assert.equal(store.markFirstSuccessfulCall('u2', identity('203.0.113.2', 'device-other')), false);
  assert.equal(store.summary('u2').wallet.available, 0);
  fs.rmSync(f.directory, { recursive: true, force: true });
});

test('successful invite rewards are idempotent and limited per inviter per day', () => {
  const f = fixture({ dailyInviteLimit: 1 });
  const { store } = f;
  store.ensure('inviter');
  const code = store.summary('inviter').invite.code;
  assert.equal(store.linkInvitee('invitee-a', code), true);
  assert.equal(store.linkInvitee('invitee-b', code), true);
  assert.equal(store.markFirstSuccessfulCall('invitee-a', identity('', 'invitee-device-a')), true);
  assert.equal(store.markFirstSuccessfulCall('invitee-a', identity('', 'invitee-device-a')), false);
  assert.equal(store.markFirstSuccessfulCall('invitee-b', identity('', 'invitee-device-b')), true);
  assert.equal(store.summary('inviter').wallet.available, 1);
  assert.equal(store.summary('inviter').invite.stats.completed, 1);
  assert.equal(store.summary('invitee-a').wallet.available, 3);
  assert.equal(store.summary('invitee-b').wallet.available, 2);
  fs.rmSync(f.directory, { recursive: true, force: true });
});

test('recharge principal credits payer while first and repeat rebates credit the inviter', () => {
  const f = fixture();
  const { store } = f;
  const inviteCode = store.summary('inviter').invite.code;
  assert.equal(store.linkInvitee('invitee', inviteCode), true);

  // 未被邀请的用户充值只有本金，没有充值返利。
  store.createOrder({ userId: 'non-invited', outTradeNo: 'o0', orderNo: 'm0', amount: '20.00', channel: 1 });
  assert.equal(store.confirmPaid({ outTradeNo: 'o0', orderNo: 'm0', channel: 1, amount: '20.00' }).ok, true);
  assert.equal(store.summary('non-invited').wallet.available, 20);
  assert.equal(store.summary('non-invited').wallet.pending, 0);

  store.createOrder({ userId: 'invitee', outTradeNo: 'o1', orderNo: 'm1', amount: '20.00', channel: 1 });
  assert.equal(store.confirmPaid({ outTradeNo: 'o1', orderNo: 'm1', channel: 1, amount: '20.00' }).ok, true);
  assert.equal(store.confirmPaid({ outTradeNo: 'o1', orderNo: 'm1', channel: 1, amount: '20.00' }).duplicate, true);
  assert.equal(store.summary('invitee').wallet.available, 20);
  assert.equal(store.summary('invitee').wallet.pending, 0);
  assert.equal(store.summary('inviter').wallet.available, 0);
  assert.equal(store.summary('inviter').wallet.pending, 3);
  const firstRebate = store.summary('inviter').rewards.find((r) => r.kind === 'rebate');
  assert.match(firstRebate.title, /好友首次充值返利 15%/);
  f.advance(7 * 86400000);
  assert.equal(store.summary('inviter').wallet.available, 3);
  assert.equal(store.summary('invitee').wallet.available, 20);

  store.createOrder({ userId: 'invitee', outTradeNo: 'o2', orderNo: 'm2', amount: '10.00', channel: 2 });
  store.confirmPaid({ outTradeNo: 'o2', orderNo: 'm2', channel: 2, amount: '10.00' });
  assert.equal(store.summary('invitee').wallet.available, 30);
  assert.equal(store.summary('inviter').wallet.pending, 0.8);
  const secondRebate = store.summary('inviter').rewards.find((r) => r.kind === 'rebate' && r.status === 'pending');
  assert.match(secondRebate.title, /好友后续充值返利 8%/);
  assert.equal(store.consume('inviter', 3), 3);
  f.advance(7 * 86400000);
  assert.equal(store.summary('inviter').wallet.available, 0.8);
  fs.rmSync(f.directory, { recursive: true, force: true });
});

test('signed paid callback can settle an order after local expiry and blacklist stores IP hashes', () => {
  const f = fixture();
  const { store } = f;
  store.createOrder({ userId: 'u1', outTradeNo: 'late1', orderNo: 'm-late1', amount: '5.00', channel: 1, expiresAt: f.now() + 1000 });
  f.advance(2000);
  store.expireOrders();
  assert.equal(store.summary('u1').wallet.available, 0);
  const paid = store.confirmPaid({ outTradeNo: 'late1', orderNo: 'm-late1', amount: '5.00', channel: 1 });
  assert.equal(paid.ok, true);
  assert.equal(store.summary('u1').wallet.available, 5);
  store.updateBlacklist('ip', '203.0.113.88');
  assert.equal(store.isBlacklisted({ ip: '203.0.113.88' }), true);
  assert.equal(store.data.blacklist.ips[0], hashGrowthIdentity('203.0.113.88'));
  fs.rmSync(f.directory, { recursive: true, force: true });
});

test('malformed existing growth data is preserved and is not replaced by a fresh store', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'astra-growth-corrupt-'));
  const file = path.join(directory, 'growth.json');
  const original = '{ this is intentionally malformed';
  fs.writeFileSync(file, original);
  assert.throws(() => new GrowthStore(file), /Unable to load growth data/);
  assert.equal(fs.readFileSync(file, 'utf8'), original);
  fs.rmSync(directory, { recursive: true, force: true });
});

test('summary persists a newly issued invite code across restarts', () => {
  const f = fixture();
  const code = f.store.summary('u-persisted').invite.code;
  const reloaded = new GrowthStore(path.join(f.directory, 'growth.json'), { now: f.now });
  assert.equal(reloaded.accountByCode(code), 'u-persisted');
  fs.rmSync(f.directory, { recursive: true, force: true });
});

test('payment settlement commits order, principal, inviter rebate and topup count with one save', () => {
  const f = fixture();
  const { store } = f;
  const inviteCode = store.summary('u-inviter').invite.code;
  assert.equal(store.linkInvitee('u-atomic', inviteCode), true);
  store.createOrder({ userId: 'u-atomic', outTradeNo: 'atomic-1', orderNo: 'm-atomic-1', amount: '10.00', channel: 1 });
  let saves = 0;
  const originalSave = store.save.bind(store);
  store.save = () => { saves++; };
  assert.equal(store.confirmPaid({ outTradeNo: 'atomic-1', orderNo: 'm-atomic-1', channel: 1, amount: '10.00' }).ok, true);
  assert.equal(saves, 1);
  assert.equal(store.data.orders[0].state, 'paid');
  assert.equal(store.data.accounts['u-atomic'].topups, 1);
  assert.equal(store.data.entries.filter((e) => e.ref === 'atomic-1').length, 2);
  assert.equal(store.data.entries.find((e) => e.kind === 'rebate').userId, 'u-inviter');
  assert.equal(store.summary('u-atomic').wallet.pending, 0);
  assert.equal(store.summary('u-inviter').wallet.pending, 1.5);
  assert.equal(store.confirmPaid({ outTradeNo: 'atomic-1', orderNo: 'm-atomic-1', channel: 1, amount: '10.00' }).duplicate, true);
  assert.equal(saves, 1, 'duplicate callbacks do not persist a second credit');
  store.save = originalSave;
  fs.rmSync(f.directory, { recursive: true, force: true });
});

test('signup and first-call rewards commit each full award set with one save', () => {
  const f = fixture();
  const { store } = f;
  let saves = 0;
  const originalSave = store.save.bind(store);
  store.save = () => { saves++; };
  assert.equal(store.grantSignup('u-atomic-signup', identity('203.0.113.10', 'device-atomic-signup')), true);
  assert.equal(saves, 1);
  assert.equal(store.data.entries.filter((entry) => entry.userId === 'u-atomic-signup').length, 3);
  store.ensure('atomic-inviter');
  const inviteCode = store.data.accounts['atomic-inviter'].inviteCode;
  store.linkInvitee('u-atomic-call', inviteCode);
  saves = 0;
  assert.equal(store.markFirstSuccessfulCall('u-atomic-call', identity('', 'device-atomic-call')), true);
  assert.equal(saves, 1);
  assert.equal(store.data.entries.filter((entry) => entry.userId === 'u-atomic-call').length, 2);
  assert.equal(store.data.entries.filter((entry) => entry.userId === 'atomic-inviter').length, 1);
  store.save = originalSave;
  fs.rmSync(f.directory, { recursive: true, force: true });
});

test('failed signup, first-call and wallet-consumption saves roll all in-memory changes back', () => {
  const f = fixture();
  const { store } = f;
  const originalSave = store.save.bind(store);
  store.save = () => { throw new Error('disk full'); };
  assert.throws(() => store.grantSignup('u-rollback-signup', identity('203.0.113.11', 'device-rollback-signup')), /disk full/);
  assert.equal(store.data.accounts['u-rollback-signup'], undefined);
  assert.equal(store.data.entries.length, 0);
  assert.deepEqual(store.data.identityClaims, {});
  store.save = originalSave;
  store.ensure('u-rollback-call');
  store.addEntry('u-rollback-call', { amount: 5, kind: 'test', title: 'test' });
  originalSave();
  store.save = () => { throw new Error('disk full'); };
  assert.throws(() => store.markFirstSuccessfulCall('u-rollback-call', identity('', 'device-rollback-call')), /disk full/);
  assert.equal(store.data.accounts['u-rollback-call'].firstCallGranted, false);
  assert.equal(store.data.entries.filter((entry) => entry.kind === 'first_call').length, 0);
  assert.equal(store.data.identityClaims[hashGrowthIdentity('device-rollback-call')], undefined);
  assert.throws(() => store.consume('u-rollback-call', 2), /disk full/);
  assert.equal(store.summary('u-rollback-call').wallet.available, 5);
  store.save = originalSave;
  fs.rmSync(f.directory, { recursive: true, force: true });
});

test('failed settlement save rolls all in-memory payment changes back', () => {
  const f = fixture();
  const { store } = f;
  store.createOrder({ userId: 'u-rollback', outTradeNo: 'rollback-1', orderNo: 'm-rollback-1', amount: '10.00', channel: 1 });
  const originalSave = store.save.bind(store);
  store.save = () => { throw new Error('disk full'); };
  assert.throws(() => store.confirmPaid({ outTradeNo: 'rollback-1', orderNo: 'm-rollback-1', channel: 1, amount: '10.00' }), /disk full/);
  assert.equal(store.data.orders[0].state, 'pending');
  assert.equal(store.data.orders[0].paidAt, 0);
  assert.equal(store.data.entries.length, 0);
  assert.equal(store.data.accounts['u-rollback'], undefined);
  store.save = originalSave;
  assert.equal(store.confirmPaid({ outTradeNo: 'rollback-1', orderNo: 'm-rollback-1', channel: 1, amount: '10.00' }).ok, true);
  fs.rmSync(f.directory, { recursive: true, force: true });
});

test('risk-blocked inviters do not receive invite rewards', () => {
  const f = fixture();
  const { store } = f;
  const inviteCode = store.summary('blocked-inviter').invite.code;
  store.data.accounts['blocked-inviter'].riskBlocked = true;
  store.linkInvitee('eligible-invitee', inviteCode);
  assert.equal(store.markFirstSuccessfulCall('eligible-invitee', identity('', 'fresh-device-eligible')), true);
  assert.equal(store.summary('blocked-inviter').wallet.available, 0);
  assert.equal(store.data.inviteEvents.length, 0);
  assert.equal(store.summary('eligible-invitee').wallet.available, 2);
  store.createOrder({ userId: 'eligible-invitee', outTradeNo: 'blocked-inviter-recharge', orderNo: 'm-blocked', amount: '10.00', channel: 1 });
  assert.equal(store.confirmPaid({ outTradeNo: 'blocked-inviter-recharge', orderNo: 'm-blocked', channel: 1, amount: '10.00' }).ok, true);
  assert.equal(store.summary('blocked-inviter').wallet.pending, 0, 'risk-blocked inviter gets no recharge rebate');
  assert.equal(store.summary('eligible-invitee').wallet.pending, 0, 'rebate is never paid to the payer');
  fs.rmSync(f.directory, { recursive: true, force: true });
});

test('retired inviters stop accepting new referrals and do not receive late invite rewards', () => {
  const f = fixture();
  const { store } = f;
  const inviteCode = store.summary('retired-inviter').invite.code;
  store.linkInvitee('existing-invitee', inviteCode);
  assert.equal(store.retireAccount('retired-inviter'), true);
  assert.equal(store.accountByCode(inviteCode), '');
  assert.equal(store.linkInvitee('new-invitee', inviteCode), false);
  assert.equal(store.markFirstSuccessfulCall('existing-invitee', identity('', 'existing-invitee-device')), true);
  assert.equal(store.summary('retired-inviter').wallet.available, 0);
  assert.equal(store.summary('existing-invitee').wallet.available, 2);
  const reloaded = new GrowthStore(path.join(f.directory, 'growth.json'), { now: f.now });
  assert.equal(reloaded.accountByCode(inviteCode), '');
  assert.ok(reloaded.data.accounts['retired-inviter'].deletedAt);
  fs.rmSync(f.directory, { recursive: true, force: true });
});

test('purgeAccount removes account, wallet rewards, orders and invite events in one step', () => {
  const f = fixture();
  const { store } = f;
  store.ensure('purge-user');
  store.addEntry('purge-user', { amount: 5, kind: 'reward', title: 'test reward' });
  store.createOrder({ userId: 'purge-user', outTradeNo: 'purge-order', amount: '10.00', channel: 1 });
  store.data.inviteEvents.push({ inviterId: 'purge-user', inviteeId: 'purge-invitee', ts: f.now() });
  const result = store.purgeAccount('purge-user');
  assert.equal(result.account, true);
  assert.equal(result.entries, 1);
  assert.equal(result.orders, 1);
  assert.equal(result.inviteEvents, 1);
  assert.equal(store.data.accounts['purge-user'], undefined);
  assert.equal(store.data.entries.some((e) => e.userId === 'purge-user'), false);
  assert.equal(store.data.orders.some((o) => o.userId === 'purge-user'), false);
  assert.equal(store.data.inviteEvents.some((e) => e.inviterId === 'purge-user' || e.inviteeId === 'purge-user'), false);
  const reloaded = new GrowthStore(path.join(f.directory, 'growth.json'), { now: f.now });
  assert.equal(reloaded.data.accounts['purge-user'], undefined);
  assert.equal(reloaded.data.orders.some((o) => o.userId === 'purge-user'), false);
  assert.equal(reloaded.data.entries.some((e) => e.userId === 'purge-user'), false);
  fs.rmSync(f.directory, { recursive: true, force: true });
});

test('deleted inviters are not recreated and receive no recharge rebate', () => {
  const f = fixture();
  const { store } = f;
  const inviteCode = store.summary('deleted-inviter').invite.code;
  assert.equal(store.linkInvitee('invitee-after-delete', inviteCode), true);
  store.purgeAccount('deleted-inviter');
  assert.equal(store.data.accounts['deleted-inviter'], undefined);
  store.createOrder({ userId: 'invitee-after-delete', outTradeNo: 'after-delete-1', orderNo: 'm-after-delete-1', amount: '10.00', channel: 1 });
  assert.equal(store.confirmPaid({ outTradeNo: 'after-delete-1', orderNo: 'm-after-delete-1', channel: 1, amount: '10.00' }).ok, true);
  assert.equal(store.data.accounts['deleted-inviter'], undefined);
  assert.equal(store.data.entries.some((e) => e.kind === 'rebate'), false);
  assert.equal(store.summary('invitee-after-delete').wallet.available, 10);
  assert.equal(store.summary('invitee-after-delete').wallet.pending, 0);
  fs.rmSync(f.directory, { recursive: true, force: true });
});

test('order retention keeps pending orders and refuses to evict them at capacity', () => {
  const f = fixture();
  const { store } = f;
  store.data.orders = Array.from({ length: 50000 }, (_, i) => ({ outTradeNo: `old-${i}`, state: i === 0 ? 'pending' : 'paid', createdAt: i }));
  store.createOrder({ userId: 'u-order-cap', outTradeNo: 'new-pending', amount: '1.00', channel: 1 });
  assert.equal(store.data.orders.length, 50000);
  assert.equal(store.data.orders.some((o) => o.outTradeNo === 'old-0' && o.state === 'pending'), true);

  store.data.orders = Array.from({ length: 50000 }, (_, i) => ({ outTradeNo: `pending-${i}`, state: 'pending', createdAt: i }));
  assert.throws(() => store.createOrder({ userId: 'u-order-cap', outTradeNo: 'overflow', amount: '1.00', channel: 1 }), /Too many pending payment orders/);
  assert.equal(store.data.orders.length, 50000);
  assert.equal(store.data.orders.some((o) => o.outTradeNo === 'pending-0'), true);
  fs.rmSync(f.directory, { recursive: true, force: true });
});


test('first-call reward can be deferred until email verification and still pays invite reward', () => {
  const f = fixture();
  const { store } = f;
  store.ensure('inviter');
  const code = store.summary('inviter').invite.code;
  assert.equal(store.linkInvitee('sso-invitee', code), true);
  assert.equal(store.markFirstSuccessfulCallPending('sso-invitee'), true);
  assert.equal(store.markFirstSuccessfulCallPending('sso-invitee'), false);
  assert.equal(store.summary('sso-invitee').wallet.available, 0);
  assert.equal(store.grantSignup('sso-invitee', identity('198.51.100.7', 'sso-device-pending')), true);
  assert.equal(store.markFirstSuccessfulCall('sso-invitee', identity('198.51.100.7', 'sso-device-pending')), true);
  assert.equal(store.summary('sso-invitee').wallet.available, 4);
  assert.equal(store.summary('inviter').wallet.available, 1);
  assert.equal(store.data.accounts['sso-invitee'].firstCallPending, false);
  fs.rmSync(f.directory, { recursive: true, force: true });
});

test('rollbackNewAccount removes a failed registration, its rewards, invite link and identity claims', () => {
  const f = fixture();
  const { store } = f;
  store.ensure('inviter');
  const code = store.summary('inviter').invite.code;
  assert.equal(store.linkInvitee('retry-user', code), true);
  assert.equal(store.grantSignup('retry-user', identity('198.51.100.8', 'retry-device-001')), true);
  store.rollbackNewAccount('retry-user');
  assert.equal(store.data.accounts['retry-user'], undefined);
  assert.equal(store.data.entries.some((e) => e.userId === 'retry-user'), false);
  assert.equal(store.grantSignup('retry-user', identity('198.51.100.8', 'retry-device-001')), true);
  assert.equal(store.summary('retry-user').wallet.available, 1);
  fs.rmSync(f.directory, { recursive: true, force: true });
});
