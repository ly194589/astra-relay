import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import net from 'node:net';
import tls from 'node:tls';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const certUrl = new URL('./smtp-fixtures/localhost-cert.pem', import.meta.url);
// This published key and certificate are used only by the loopback test server.
const credentials = {
  key: readFileSync(new URL('./smtp-fixtures/localhost-key.pem', import.meta.url)),
  cert: readFileSync(certUrl),
};
const smtpUrl = new URL('../smtp.js', import.meta.url).href;
const message = {
  host: '127.0.0.1',
  from: 'sender@example.test',
  to: 'recipient@example.test',
  subject: '邮箱验证码',
  text: '你的验证码是 012345。'.repeat(10),
  user: 'smtp-test',
  pass: 'test-password',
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

async function startSmtp(t, { secure = true, bareReply = false, authCode = 235, dataCode = 354, dropOnQuit = false } = {}) {
  const context = tls.createSecureContext(credentials);
  const commands = [];
  const messages = [];
  const attach = (socket, encrypted, greet) => {
    let pending = '';
    let data = null;
    socket.on('error', () => {});
    const reply = (line) => socket.write(line + '\r\n');
    const onData = (chunk) => {
      pending += chunk.toString('utf8');
      for (let end; (end = pending.indexOf('\r\n')) >= 0;) {
        const line = pending.slice(0, end);
        pending = pending.slice(end + 2);
        if (data) {
          if (line === '.') {
            messages.push(data);
            data = null;
            reply('250 queued');
          } else data.push(line);
          continue;
        }
        commands.push({ line, encrypted });
        if (line.startsWith('EHLO ')) {
          reply(`250-localhost\r\n250-${encrypted ? 'AUTH PLAIN' : 'STARTTLS'}\r\n${bareReply ? '250' : '250 OK'}`);
        } else if (line === 'STARTTLS' && !encrypted) {
          socket.removeListener('data', onData);
          socket.write('220 ready to start TLS\r\n', () => {
            attach(new tls.TLSSocket(socket, { isServer: true, secureContext: context }), true, false);
          });
          return;
        } else if (line.startsWith('AUTH PLAIN ')) reply(`${authCode} authentication reply`);
        else if (line.startsWith('MAIL FROM:') || line.startsWith('RCPT TO:')) reply(bareReply ? '250' : '250 OK');
        else if (line === 'DATA') { data = []; reply(`${dataCode} message data reply`); }
        else if (line === 'QUIT') {
          if (dropOnQuit) socket.destroy();
          else socket.end('221 goodbye\r\n');
        } else reply('500 unexpected command');
      }
    };
    socket.on('data', onData);
    if (greet) reply('220 localhost test SMTP');
  };
  const server = secure
    ? tls.createServer(credentials, (socket) => attach(socket, true, true))
    : net.createServer((socket) => attach(socket, false, true));
  const port = await listen(t, server);
  return { port, commands, messages, secure };
}

function send({ port, secure }, overrides) {
  const options = { ...message, port, secure, timeoutMs: 1500, ...overrides };
  // Test trust is isolated to the child process. Certificate and hostname checks stay enabled.
  return run(process.execPath, ['--input-type=module', '-e',
    `import { sendSmtpMail } from ${JSON.stringify(smtpUrl)}; console.log(await sendSmtpMail(${JSON.stringify(options)}));`,
  ], { env: { ...process.env, NODE_EXTRA_CA_CERTS: fileURLToPath(certUrl) }, timeout: 4500 });
}

for (const secure of [true, false]) {
  test(`sends an authenticated UTF-8 SMTP message over ${secure ? 'implicit TLS' : 'STARTTLS'}`, async (t) => {
    const server = await startSmtp(t, { secure });
    const { stdout } = await send(server);
    assert.equal(stdout.trim(), 'true');
    const auth = server.commands.find(({ line }) => line.startsWith('AUTH PLAIN '));
    assert.ok(auth?.encrypted);
    assert.equal(Buffer.from(auth.line.slice('AUTH PLAIN '.length), 'base64').toString(), '\0smtp-test\0test-password');
    assert.ok(server.commands.some(({ line }) => line === 'MAIL FROM:<sender@example.test>'));
    assert.ok(server.commands.some(({ line }) => line === 'RCPT TO:<recipient@example.test>'));
    if (!secure) {
      const cleartextCommands = server.commands.filter(({ encrypted }) => !encrypted).map(({ line }) => line.split(' ')[0]);
      assert.deepEqual(cleartextCommands, ['EHLO', 'STARTTLS']);
    }
    assert.equal(server.messages.length, 1);
    const lines = server.messages[0];
    const subject = lines.find((line) => line.startsWith('Subject: '));
    assert.equal(Buffer.from(/^Subject: =\?UTF-8\?B\?(.+)\?=$/.exec(subject)[1], 'base64').toString('utf8'), message.subject);
    const body = lines.slice(lines.indexOf('') + 1).filter(Boolean);
    assert.ok(body.every((line) => line.length <= 76));
    assert.equal(Buffer.from(body.join(''), 'base64').toString('utf8'), message.text);
  });
}

test('accepts SMTP replies without a text suffix', async (t) => {
  const server = await startSmtp(t, { bareReply: true });
  assert.equal((await send(server)).stdout.trim(), 'true');
});

test('stops before MAIL FROM if AUTH returns a continuation instead of success', async (t) => {
  const server = await startSmtp(t, { authCode: 334 });
  await assert.rejects(send(server), /SMTP command failed \(334\)/);
  assert.ok(!server.commands.some(({ line }) => line.startsWith('MAIL FROM:')));
});

test('waits for code 354 before sending the message body', async (t) => {
  const server = await startSmtp(t, { dataCode: 334 });
  await assert.rejects(send(server), /SMTP command failed \(334\)/);
  assert.equal(server.messages.length, 0);
});

test('reports delivery after the server accepts DATA even if it closes on QUIT', async (t) => {
  const server = await startSmtp(t, { dropOnQuit: true });
  assert.equal((await send(server)).stdout.trim(), 'true');
  assert.equal(server.messages.length, 1);
});

test('times out when the server stalls during the initial TLS handshake', async (t) => {
  const port = await listen(t, net.createServer());
  await assert.rejects(send({ port, secure: true }, { timeoutMs: 400 }), /SMTP timeout/);
});
