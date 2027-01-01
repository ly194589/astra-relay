import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const DAY = 24 * 60 * 60 * 1000;
const round8 = (n) => Math.round((Number(n) || 0) * 1e8) / 1e8;
const newId = (prefix) => `${prefix}_${crypto.randomBytes(10).toString('hex')}`;
const randomCode = () => crypto.randomBytes(5).toString('hex').toUpperCase();
const MAX_STORED_ORDERS = 50000;

export class GrowthStore {
  constructor(file, { dailyInviteLimit = 10, now = () => Date.now(), identitySecret = '', onSave = null } = {}) {
    this.file = file;
    this.onSave = typeof onSave === 'function' ? onSave : null;
    this.dailyInviteLimit = dailyInviteLimit;
    this.now = now;
    this.identitySecret = String(identitySecret || '');
    this.data = { version: 1, accounts: {}, entries: [], orders: [], identityClaims: {}, inviteEvents: [], blacklist: { emails: [], domains: [], usernames: [], ips: [] } };
    this.load();
  }

  load() {
    let raw;
    try {
      raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
    } catch (error) {
      if (error && error.code === 'ENOENT') {
        this.save();
        return;
      }
      throw new Error(`Unable to load growth data from ${this.file}: ${error.message}`, { cause: error });
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`Invalid growth data in ${this.file}`);
    if (raw.accounts !== undefined && (!raw.accounts || typeof raw.accounts !== 'object' || Array.isArray(raw.accounts))) throw new Error(`Invalid growth accounts in ${this.file}`);
    for (const key of ['entries', 'orders', 'inviteEvents']) if (raw[key] !== undefined && !Array.isArray(raw[key])) throw new Error(`Invalid growth ${key} in ${this.file}`);
    for (const key of ['identityClaims', 'blacklist']) if (raw[key] !== undefined && (!raw[key] || typeof raw[key] !== 'object' || Array.isArray(raw[key]))) throw new Error(`Invalid growth ${key} in ${this.file}`);
    this.data.accounts = raw.accounts || {};
    this.data.entries = raw.entries || [];
    this.data.orders = raw.orders || [];
    this.data.identityClaims = raw.identityClaims || {};
    this.data.inviteEvents = raw.inviteEvents || [];
    const blacklist = raw.blacklist || {};
    this.data.blacklist = {};
    for (const key of ['emails', 'domains', 'usernames', 'ips']) {
      if (blacklist[key] !== undefined && !Array.isArray(blacklist[key])) throw new Error(`Invalid growth blacklist ${key} in ${this.file}`);
      this.data.blacklist[key] = blacklist[key] || [];
    }
    if (this.data.entries.some((e) => !e || typeof e !== 'object' || Array.isArray(e) || !e.userId || !Number.isFinite(Number(e.amount)) || Number(e.amount) < 0 || !Number.isFinite(Number(e.remaining)))) throw new Error(`Invalid growth reward entry in ${this.file}`);
    if (this.data.orders.some((o) => !o || typeof o !== 'object' || Array.isArray(o) || !o.outTradeNo)) throw new Error(`Invalid growth payment order in ${this.file}`);
    if (this.data.inviteEvents.some((e) => !e || typeof e !== 'object' || Array.isArray(e) || !Number.isFinite(Number(e.ts)))) throw new Error(`Invalid growth invite event in ${this.file}`);
    this.data.entries = this.data.entries.filter((e) => e && typeof e === 'object' && e.userId && Number(e.amount) >= 0);
    this.save();
  }

  save() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const temp = `${this.file}.tmp`;
    fs.writeFileSync(temp, JSON.stringify({ ...this.data, updatedAt: this.now() }, null, 2), { mode: 0o600 });
    fs.renameSync(temp, this.file);
    try { if (this.onSave) this.onSave(); } catch {}
  }

  commitMutation(mutator, { accountIds = [], entries = false, identityClaims = false, inviteEvents = false, remainingRows = [] } = {}) {
    const previous = {
      accounts: new Map(accountIds.map((id) => [String(id), Object.hasOwn(this.data.accounts, String(id)) ? { ...this.data.accounts[String(id)] } : null])),
      entries: entries ? [...this.data.entries] : null,
      identityClaims: identityClaims ? { ...this.data.identityClaims } : null,
      inviteEvents: inviteEvents ? [...this.data.inviteEvents] : null,
      remainingRows: remainingRows.map((row) => [row, row.remaining]),
    };
    try {
      const { value, changed = true } = mutator();
      if (changed) this.save();
      return value;
    } catch (error) {
      for (const [id, account] of previous.accounts) {
        if (account) this.data.accounts[id] = account;
        else delete this.data.accounts[id];
      }
      if (previous.entries) this.data.entries = previous.entries;
      if (previous.identityClaims) this.data.identityClaims = previous.identityClaims;
      if (previous.inviteEvents) this.data.inviteEvents = previous.inviteEvents;
      for (const [row, remaining] of previous.remainingRows) row.remaining = remaining;
      throw error;
    }
  }

  hashIdentity(value) {
    const normalized = String(value || '').trim().toLowerCase();
    if (!normalized) return '';
    return this.identitySecret
      ? crypto.createHmac('sha256', this.identitySecret).update(normalized).digest('hex')
      : hashGrowthIdentity(normalized);
  }

  ensure(userId) {
    const id = String(userId || '');
    if (!id) throw new TypeError('userId required');
    if (!this.data.accounts[id]) this.data.accounts[id] = { inviteCode: randomCode(), invitedBy: '', signupGranted: false, firstCallGranted: false, firstCallPending: false, riskBlocked: false, topups: 0, completedInvites: 0 };
    const account = this.data.accounts[id];
    if (!account.inviteCode) account.inviteCode = randomCode();
    account.invitedBy = String(account.invitedBy || '');
    account.signupGranted = !!account.signupGranted;
    account.firstCallGranted = !!account.firstCallGranted;
    account.firstCallPending = !!account.firstCallPending;
    account.riskBlocked = !!account.riskBlocked;
    account.topups = Math.max(0, Number(account.topups) || 0);
    account.completedInvites = Math.max(0, Number(account.completedInvites) || 0);
    return account;
  }

  accountByCode(code) {
    const normalized = String(code || '').trim().toUpperCase();
    if (!/^[A-F0-9]{10}$/.test(normalized)) return '';
    return Object.entries(this.data.accounts).find(([, a]) => a && !a.deletedAt && a.inviteCode === normalized)?.[0] || '';
  }

  retireAccount(userId) {
    const id = String(userId || '');
    if (!id) throw new TypeError('userId required');
    return this.commitMutation(() => {
      const account = this.ensure(id);
      if (account.deletedAt) return { value: false, changed: false };
      account.deletedAt = this.now();
      account.riskBlocked = true;
      return { value: true };
    }, { accountIds: [id] });
  }

  // 后台一键删除账号：移除钱包奖励、充值订单、邀请记录与账户资料；保留设备/IP 身份声明用于防刷。
  purgeAccount(userId) {
    const id = String(userId || '');
    if (!id) throw new TypeError('userId required');
    const snapshotAccounts = { ...this.data.accounts };
    const snapshotEntries = this.data.entries;
    const snapshotOrders = this.data.orders;
    const snapshotInviteEvents = this.data.inviteEvents;
    try {
      const hadAccount = Object.hasOwn(this.data.accounts, id);
      const entries = this.data.entries.filter((e) => String(e.userId) !== id);
      const orders = this.data.orders.filter((o) => String(o.userId) !== id);
      const inviteEvents = this.data.inviteEvents.filter((e) => String(e.inviterId) !== id && String(e.inviteeId) !== id);
      const changed = hadAccount || entries.length !== this.data.entries.length || orders.length !== this.data.orders.length || inviteEvents.length !== this.data.inviteEvents.length;
      if (!changed) return { account: false, entries: 0, orders: 0, inviteEvents: 0 };
      delete this.data.accounts[id];
      this.data.entries = entries;
      this.data.orders = orders;
      this.data.inviteEvents = inviteEvents;
      this.save();
      return {
        account: hadAccount,
        entries: snapshotEntries.length - entries.length,
        orders: snapshotOrders.length - orders.length,
        inviteEvents: snapshotInviteEvents.length - inviteEvents.length,
      };
    } catch (error) {
      this.data.accounts = snapshotAccounts;
      this.data.entries = snapshotEntries;
      this.data.orders = snapshotOrders;
      this.data.inviteEvents = snapshotInviteEvents;
      throw error;
    }
  }

  // 回滚一次失败的注册初始化：连同身份声明一起撤掉，避免用户重试时被自己的首次声明挡住。
  rollbackNewAccount(userId) {
    const id = String(userId || '');
    if (!id) throw new TypeError('userId required');
    const previous = {
      accounts: this.data.accounts,
      entries: this.data.entries,
      orders: this.data.orders,
      inviteEvents: this.data.inviteEvents,
      identityClaims: this.data.identityClaims,
    };
    try {
      this.data.accounts = { ...previous.accounts };
      delete this.data.accounts[id];
      this.data.entries = previous.entries.filter((e) => String(e.userId) !== id);
      this.data.orders = previous.orders.filter((o) => String(o.userId) !== id);
      this.data.inviteEvents = previous.inviteEvents.filter((e) => String(e.inviterId) !== id && String(e.inviteeId) !== id);
      const claims = {};
      for (const [key, owner] of Object.entries(previous.identityClaims || {})) {
        if (String(owner) !== id) claims[key] = owner;
      }
      this.data.identityClaims = claims;
      this.save();
    } catch (error) {
      this.data.accounts = previous.accounts;
      this.data.entries = previous.entries;
      this.data.orders = previous.orders;
      this.data.inviteEvents = previous.inviteEvents;
      this.data.identityClaims = previous.identityClaims;
      throw error;
    }
  }

  isBlacklisted({ email = '', username = '', ip = '' } = {}) {
    const block = this.data.blacklist;
    const normalizedEmail = String(email || '').trim().toLowerCase();
    const domain = normalizedEmail.split('@').pop() || '';
    const normalizedUsername = String(username || '').trim().toLowerCase();
    const ipHash = this.hashIdentity(ip);
    return block.emails.includes(normalizedEmail) || block.domains.includes(domain) || block.usernames.includes(normalizedUsername) || (ipHash && block.ips.includes(ipHash));
  }

  updateBlacklist(kind, value, remove = false) {
    const keys = { email: 'emails', domain: 'domains', username: 'usernames', ip: 'ips' };
    const key = keys[kind];
    if (!key) throw new TypeError('blacklist kind must be email, domain, username, or ip');
    let normalized = String(value || '').trim().toLowerCase();
    if (kind === 'ip' && !(remove && /^[a-f0-9]{64}$/.test(normalized))) normalized = this.hashIdentity(normalized);
    if (!normalized || normalized.length > 256) throw new TypeError('blacklist value is invalid');
    const arr = this.data.blacklist[key];
    const idx = arr.indexOf(normalized);
    if (remove) { if (idx >= 0) arr.splice(idx, 1); }
    else if (idx < 0) arr.push(normalized);
    this.save();
    return true;
  }

  linkInvitee(userId, code) {
    const account = this.ensure(userId);
    const inviterId = this.accountByCode(code);
    if (!inviterId || inviterId === userId || account.invitedBy) return false;
    account.invitedBy = inviterId;
    this.save();
    return true;
  }

  identityEligible(userId, identities = {}) {
    return this.commitMutation(() => {
      const result = this.checkIdentityEligibility(userId, identities);
      return { value: result.eligible, changed: result.changed };
    }, { accountIds: [userId], identityClaims: true });
  }

  checkIdentityEligibility(userId, identities = {}) {
    const id = String(userId);
    const existed = !!this.data.accounts[id];
    const account = this.ensure(id);
    let changed = !existed;
    if (account.riskBlocked) return { eligible: false, changed };
    const claims = [identities.ipHash, identities.deviceHash].filter((x) => typeof x === 'string' && /^[a-f0-9]{64}$/.test(x));
    for (const key of claims) {
      const owner = this.data.identityClaims[key];
      if (owner && owner !== id) {
        account.riskBlocked = true;
        return { eligible: false, changed: true };
      }
    }
    for (const key of claims) {
      if (this.data.identityClaims[key] !== id) {
        this.data.identityClaims[key] = id;
        changed = true;
      }
    }
    return { eligible: true, changed };
  }

  createEntry(userId, { amount, kind, title, availableAt, expiresAt = 0, ref = '', idempotencyKey = '' }) {
    const value = round8(amount);
    if (!(value > 0)) return null;
    if (idempotencyKey && this.data.entries.some((e) => e.idempotencyKey === idempotencyKey)) return null;
    const cutoff = this.now() - 180 * DAY;
    this.data.entries = this.data.entries.filter((e) => Number(e.createdAt) >= cutoff || (Number(e.remaining) > 0 && (!Number(e.expiresAt) || Number(e.expiresAt) > this.now())));
    const row = {
      id: newId('rw'), userId: String(userId), amount: value, remaining: value,
      kind: String(kind || 'reward'), title: String(title || '奖励金').slice(0, 80),
      createdAt: this.now(), availableAt: Number(availableAt) || this.now(), expiresAt: Number(expiresAt) || 0,
      ref: String(ref || '').slice(0, 100), idempotencyKey: String(idempotencyKey || ''),
    };
    this.data.entries.push(row);
    return row;
  }

  addEntry(userId, options) {
    const priorEntries = [...this.data.entries];
    const row = this.createEntry(userId, options);
    if (!row) return null;
    try { this.save(); }
    catch (error) { this.data.entries = priorEntries; throw error; }
    return row;
  }

  grantSignup(userId, identities) {
    return this.commitMutation(() => {
      const accountExisted = !!this.data.accounts[String(userId)];
      const account = this.ensure(userId);
      if (account.signupGranted) return { value: false, changed: false };
      const identity = this.checkIdentityEligibility(userId, identities);
      if (!identity.eligible) return { value: false, changed: identity.changed || !accountExisted };
      account.signupGranted = true;
      const now = this.now();
      for (const [offset, label] of [[0, '注册奖励（第 1 期）'], [3 * DAY, '注册奖励（第 2 期）'], [7 * DAY, '注册奖励（第 3 期）']]) {
        this.createEntry(userId, { amount: 1, kind: 'signup', title: label, availableAt: now + offset, expiresAt: now + offset + 14 * DAY, idempotencyKey: `signup:${userId}:${offset}` });
      }
      return { value: true };
    }, { accountIds: [userId], entries: true, identityClaims: true });
  }

  // 尚未验证邮箱的 SSO 新账号先记下「已完成首次成功调用」，验证邮箱后补发首次调用/邀请奖励。
  markFirstSuccessfulCallPending(userId) {
    const id = String(userId || '');
    if (!id) throw new TypeError('userId required');
    const existing = this.data.accounts[id];
    if (existing?.firstCallGranted || existing?.firstCallPending || existing?.riskBlocked) return false;
    return this.commitMutation(() => {
      const accountExisted = !!this.data.accounts[id];
      const account = this.ensure(id);
      if (account.firstCallGranted || account.firstCallPending || account.riskBlocked) return { value: false, changed: !accountExisted };
      account.firstCallPending = true;
      return { value: true, changed: true };
    }, { accountIds: [id] });
  }

  markFirstSuccessfulCall(userId, identities) {
    const existingAccount = this.data.accounts[String(userId)];
    if (existingAccount?.firstCallGranted) return false;
    const inviterId = String(existingAccount?.invitedBy || '');
    return this.commitMutation(() => {
      const accountExisted = !!this.data.accounts[String(userId)];
      const account = this.ensure(userId);
      if (account.firstCallGranted) return { value: false, changed: false };
      const pendingCleared = !!account.firstCallPending;
      account.firstCallPending = false;
      const identity = this.checkIdentityEligibility(userId, identities);
      if (!identity.eligible) return { value: false, changed: identity.changed || pendingCleared || !accountExisted };
      account.firstCallGranted = true;
      const now = this.now();
      this.createEntry(userId, { amount: 2, kind: 'first_call', title: '首次成功调用奖励', expiresAt: now + 14 * DAY, idempotencyKey: `first-call:${userId}` });
      const inviterId = account.invitedBy;
      if (inviterId) {
        const start = dayFloor(now);
        this.data.inviteEvents = this.data.inviteEvents.filter((e) => e.ts >= now - 45 * DAY);
        const count = this.data.inviteEvents.filter((e) => e.inviterId === inviterId && e.ts >= start).length;
        const inviter = this.data.accounts[inviterId];
        if (count < this.dailyInviteLimit && inviter && !inviter.deletedAt && !inviter.riskBlocked) {
          this.createEntry(userId, { amount: 1, kind: 'invite', title: '邀请好友奖励', expiresAt: now + 14 * DAY, idempotencyKey: `invitee:${userId}` });
          this.createEntry(inviterId, { amount: 1, kind: 'invite', title: '好友邀请奖励', expiresAt: now + 14 * DAY, idempotencyKey: `inviter:${userId}` });
          this.ensure(inviterId).completedInvites++;
          this.data.inviteEvents.push({ inviterId, inviteeId: String(userId), ts: now });
        }
      }
      return { value: true };
    }, { accountIds: [userId, inviterId].filter(Boolean), entries: true, identityClaims: true, inviteEvents: true });
  }

  createOrder(order) {
    this.expireOrders();
    const existing = this.data.orders.find((o) => o.outTradeNo === order.outTradeNo);
    if (existing) return existing;
    const priorOrders = [...this.data.orders];
    const row = { ...order, state: 'pending', createdAt: this.now(), paidAt: 0, creditedAt: 0 };
    this.data.orders.push(row);
    if (this.data.orders.length > MAX_STORED_ORDERS) {
      const excess = this.data.orders.length - MAX_STORED_ORDERS;
      const terminalIndexes = [];
      for (let i = 0; i < this.data.orders.length && terminalIndexes.length < excess; i++) {
        if (this.data.orders[i].state !== 'pending') terminalIndexes.push(i);
      }
      if (terminalIndexes.length < excess) {
        this.data.orders.pop();
        throw new Error('Too many pending payment orders to safely create another order');
      }
      const remove = new Set(terminalIndexes);
      this.data.orders = this.data.orders.filter((_, i) => !remove.has(i));
    }
    try { this.save(); }
    catch (error) { this.data.orders = priorOrders; throw error; }
    return row;
  }

  expireOrders() {
    const now = this.now();
    const changed = [];
    for (const order of this.data.orders) {
      if (order.state === 'pending' && Number(order.expiresAt) > 0 && Number(order.expiresAt) <= now) { changed.push(order); order.state = 'expired'; }
    }
    if (changed.length) {
      try { this.save(); }
      catch (error) { for (const order of changed) order.state = 'pending'; throw error; }
    }
  }

  confirmPaid({ outTradeNo, orderNo, channel, amount, paidAt }) {
    const row = this.data.orders.find((o) => o.outTradeNo === String(outTradeNo || ''));
    if (!row) return { ok: false, code: 'ORDER_NOT_FOUND' };
    if (row.orderNo && orderNo && String(row.orderNo) !== String(orderNo)) return { ok: false, code: 'ORDER_MISMATCH' };
    if (Number(row.channel) !== Number(channel) || String(row.amount) !== String(amount)) return { ok: false, code: 'PAYMENT_MISMATCH' };
    if (row.state === 'paid') return { ok: true, duplicate: true, order: row };
    // The signed provider callback is authoritative even if the local pending-order timer
    // already marked the record expired while the callback was delayed in transit.
    if (row.state !== 'pending' && row.state !== 'expired') return { ok: false, code: 'ORDER_NOT_PENDING' };
    const userId = String(row.userId);
    const previousAccount = this.data.accounts[userId];
    const inviterId = String(previousAccount?.invitedBy || '');
    const priorOrder = { ...row };
    const priorEntries = this.data.entries;
    const priorAccounts = new Map([[userId, previousAccount ? { ...previousAccount } : null]]);
    if (inviterId && inviterId !== userId) {
      const previousInviter = this.data.accounts[inviterId];
      priorAccounts.set(inviterId, previousInviter ? { ...previousInviter } : null);
    }
    try {
      row.state = 'paid'; row.orderNo = String(orderNo || row.orderNo || ''); row.paidAt = Number(paidAt) > 0 ? Number(paidAt) * 1000 : this.now();
      row.creditedAt = this.now();
      const account = this.ensure(userId);
      const amountNum = Number(row.amount);
      this.createEntry(userId, { amount: amountNum, kind: 'topup', title: '账户充值', ref: row.outTradeNo, idempotencyKey: `topup:${row.outTradeNo}` });
      const firstTopup = account.topups === 0;
      account.topups++;
      // 充值返利只发给邀请人：被邀请人首充返 15%，后续充值返 8%；受邀账号或被邀请人命中风控时不发放。
      if (inviterId && inviterId !== userId && !account.riskBlocked) {
        const inviter = this.data.accounts[inviterId];
        if (inviter && !inviter.deletedAt && !inviter.riskBlocked) {
          const rebateRate = firstTopup ? 0.15 : 0.08;
          const rebateAvailableAt = this.now() + 7 * DAY;
          this.createEntry(inviterId, {
            amount: round8(amountNum * rebateRate), kind: 'rebate',
            title: firstTopup ? '好友首次充值返利 15%' : '好友后续充值返利 8%',
            availableAt: rebateAvailableAt, expiresAt: rebateAvailableAt + 14 * DAY, ref: row.outTradeNo,
            idempotencyKey: `rebate:${row.outTradeNo}`,
          });
        }
      }
      this.save();
    } catch (error) {
      for (const key of Object.keys(row)) if (!Object.hasOwn(priorOrder, key)) delete row[key];
      Object.assign(row, priorOrder);
      this.data.entries = priorEntries;
      for (const [id, snapshot] of priorAccounts) {
        if (snapshot) this.data.accounts[id] = snapshot;
        else delete this.data.accounts[id];
      }
      throw error;
    }
    return { ok: true, duplicate: false, order: row };
  }

  consume(userId, amount) {
    let remaining = Math.max(0, round8(amount));
    if (!remaining) return 0;
    const now = this.now();
    const eligible = this.data.entries.filter((e) => e.userId === userId && e.remaining > 0 && e.availableAt <= now && (!e.expiresAt || e.expiresAt > now))
      .sort((a, b) => (a.expiresAt || Number.MAX_SAFE_INTEGER) - (b.expiresAt || Number.MAX_SAFE_INTEGER) || a.createdAt - b.createdAt);
    const used = this.commitMutation(() => {
      let total = 0;
      for (const row of eligible) {
        const take = Math.min(row.remaining, remaining);
        row.remaining = round8(row.remaining - take); remaining = round8(remaining - take); total = round8(total + take);
        if (remaining <= 0) break;
      }
      return { value: total, changed: total > 0 };
    }, { remainingRows: eligible });
    return used;
  }

  summary(userId) {
    const previousAccount = this.data.accounts[String(userId)] ? { ...this.data.accounts[String(userId)] } : null;
    const hadInviteCode = !!(previousAccount && previousAccount.inviteCode);
    const account = this.ensure(userId);
    if (!hadInviteCode) {
      try { this.save(); }
      catch (error) {
        if (previousAccount) this.data.accounts[String(userId)] = previousAccount;
        else delete this.data.accounts[String(userId)];
        throw error;
      }
    }
    const now = this.now();
    const rows = this.data.entries.filter((e) => e.userId === userId).sort((a, b) => b.createdAt - a.createdAt);
    let available = 0, pending = 0;
    for (const row of rows) {
      if (row.remaining <= 0 || (row.expiresAt && row.expiresAt <= now)) continue;
      if (row.availableAt <= now) available += row.remaining;
      else pending += row.remaining;
    }
    const todayStart = dayFloor(now);
    const completed = account.completedInvites;
    const today = this.data.inviteEvents.filter((e) => e.inviterId === userId && e.ts >= todayStart).length;
    return {
      wallet: { available: round8(available), pending: round8(pending), currency: 'CNY' },
      invite: { code: account.inviteCode, invitedBy: account.invitedBy, stats: { completed, today, dailyLimit: this.dailyInviteLimit, remainingToday: Math.max(0, this.dailyInviteLimit - today) } },
      rewards: rows.slice(0, 100).map((e) => ({ id: e.id, title: e.title, kind: e.kind, amount: e.amount, remaining: e.remaining, status: e.remaining <= 0 ? 'used' : e.expiresAt && e.expiresAt <= now ? 'expired' : e.availableAt > now ? 'pending' : 'available', createdAt: e.createdAt, availableAt: e.availableAt, expiresAt: e.expiresAt || 0 })),
    };
  }
}

function dayFloor(ts) {
  const d = new Date(ts + 8 * 3600 * 1000);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - 8 * 3600 * 1000;
}

export function hashGrowthIdentity(value) {
  const normalized = String(value || '').trim().toLowerCase();
  return normalized ? crypto.createHash('sha256').update(normalized).digest('hex') : '';
}
