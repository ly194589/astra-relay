import net from 'node:net';
import tls from 'node:tls';

function tlsOptions(host) {
  return { host, servername: net.isIP(host) ? undefined : host, rejectUnauthorized: true };
}

function waitForConnect(socket, event) {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      socket.removeListener('error', onError);
      socket.removeListener('close', onClose);
      socket.removeListener(event, onConnect);
    };
    const onError = (error) => { cleanup(); reject(error); };
    const onClose = () => onError(new Error('SMTP connection closed'));
    const onConnect = () => { cleanup(); resolve(); };
    socket.once('error', onError);
    socket.once('close', onClose);
    socket.once(event, onConnect);
  });
}

class SmtpChannel {
  constructor(socket) {
    this.buffer = '';
    this.waiters = [];
    this.failure = null;
    this.onData = (chunk) => {
      this.buffer += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : chunk;
      if (this.buffer.length > 65536) this.socket.destroy(new Error('SMTP reply too large'));
      else this.flush();
    };
    this.onError = (error) => this.fail(error);
    this.onClose = () => this.fail(new Error('SMTP connection closed'));
    this.attach(socket);
  }
  attach(socket) {
    this.socket = socket;
    socket.on('data', this.onData);
    socket.on('error', this.onError);
    socket.on('close', this.onClose);
  }
  fail(error) {
    this.failure ??= error;
    while (this.waiters.length) this.waiters.shift().reject(this.failure);
  }
  flush() {
    const waiter = this.waiters[0];
    if (!waiter) return;
    const lines = this.buffer.split(/\r?\n/);
    let code;
    for (let i = 0; i < lines.length - 1; i++) {
      const reply = /^(\d{3})([ -]|$)/.exec(lines[i]);
      if (!reply || (code && reply[1] !== code)) {
        this.fail(new Error('Invalid SMTP reply'));
        return;
      }
      code = reply[1];
      if (reply[2] !== '-') {
        this.buffer = lines.slice(i + 1).join('\n');
        this.waiters.shift().resolve(Number(code));
        this.flush();
        return;
      }
    }
  }
  readReply() {
    if (this.failure) return Promise.reject(this.failure);
    return new Promise((resolve, reject) => { this.waiters.push({ resolve, reject }); this.flush(); });
  }
  async command(command, accepted = [250]) {
    if (this.failure) throw this.failure;
    this.socket.write(`${command}\r\n`);
    const code = await this.readReply();
    if (!accepted.includes(code)) throw new Error(`SMTP command failed (${code})`);
  }
  upgradeTls(host) {
    const previous = this.socket;
    previous.removeListener('data', this.onData);
    previous.removeListener('error', this.onError);
    previous.removeListener('close', this.onClose);
    this.buffer = '';
    this.attach(tls.connect({ ...tlsOptions(host), socket: previous }));
    return waitForConnect(this.socket, 'secureConnect');
  }
}

function mailbox(value) {
  const s = String(value || '').trim();
  if (!/^[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$/.test(s) || /[\r\n]/.test(s)) throw new TypeError('邮箱地址格式无效');
  return s;
}

function encodeHeader(value) {
  return `=?UTF-8?B?${Buffer.from(String(value), 'utf8').toString('base64')}?=`;
}

export async function sendSmtpMail({ host, port, secure = true, user, pass, from, to, subject, text, timeoutMs = 15000 }) {
  if (!host || !from) throw new Error('SMTP_HOST 和 SMTP_FROM 尚未配置');
  const recipient = mailbox(to);
  const sender = mailbox(from);
  host = String(host);
  port = Number(port) || (secure ? 465 : 587);
  const channel = new SmtpChannel(secure ? tls.connect({ ...tlsOptions(host), port }) : net.connect({ host, port }));
  const timer = setTimeout(() => channel.socket.destroy(new Error('SMTP timeout')), timeoutMs);
  timer.unref?.();
  let accepted = false;
  try {
    await waitForConnect(channel.socket, secure ? 'secureConnect' : 'connect');
    const greeting = await channel.readReply();
    if (greeting !== 220) throw new Error('SMTP greeting rejected');
    await channel.command(`EHLO ${String(process.env.HOSTNAME || 'astra-relay').replace(/[^A-Za-z0-9.-]/g, '-')}`);
    if (!secure) {
      await channel.command('STARTTLS', [220]);
      await channel.upgradeTls(host);
      await channel.command('EHLO astra-relay');
    }
    if (user) await channel.command(`AUTH PLAIN ${Buffer.from(`\0${user}\0${pass || ''}`).toString('base64')}`, [235]);
    await channel.command(`MAIL FROM:<${sender}>`);
    await channel.command(`RCPT TO:<${recipient}>`, [250, 251, 252]);
    await channel.command('DATA', [354]);
    const body = (Buffer.from(String(text || ''), 'utf8').toString('base64').match(/.{1,76}/g) || []).join('\r\n');
    const message = [
      `From: ${sender}`, `To: ${recipient}`, `Subject: ${encodeHeader(subject || '')}`,
      'MIME-Version: 1.0', 'Content-Type: text/plain; charset=UTF-8', 'Content-Transfer-Encoding: base64', '', body, '.',
    ].join('\r\n');
    await channel.command(message);
    accepted = true;
    channel.socket.write('QUIT\r\n');
    return true;
  } finally {
    clearTimeout(timer);
    if (accepted) channel.socket.destroySoon();
    else channel.socket.destroy();
  }
}
