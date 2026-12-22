// DTLS client: certificate, PRF vector, and interop with OpenSSL's s_server
// (an independent implementation) over real UDP. The interop tests skip when
// no `openssl` binary is on PATH.
import { describe, test, beforeAll, afterAll } from 'vitest';
import assert from 'node:assert/strict';
import { X509Certificate } from 'node:crypto';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import dgram from 'node:dgram';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DtlsClient, tlsPrf, createSelfSignedCertificate } from '../src/voip';

test('self-signed certificate parses and verifies', () => {
  const c = createSelfSignedCertificate('wa-voip');
  const x = new X509Certificate(c.der);
  assert.equal(x.subject, 'CN=wa-voip');
  assert.equal(x.issuer, 'CN=wa-voip');
  assert.ok(x.verify(c.publicKey));
  assert.ok(new Date(x.validTo).getTime() > Date.now());
});

test('TLS 1.2 PRF (SHA-256) matches the published vector', () => {
  // https://mailarchive.ietf.org/arch/msg/tls/fzVCzk-z3FShgGJ6DOXqM1ydxms/
  const out = tlsPrf('sha256', Buffer.from('9bbe436ba940f017b17652849a71db35', 'hex'), 'test label',
    Buffer.from('a0ba9f936cda311827a6f796ffd5198c', 'hex'), 100);
  assert.equal(out.toString('hex'),
    'e3f229ba727be17b8d122620557cd453c2aab21d07c3d495329b52d4e61edb5a6b301791e90d35c9c9a46b4e14baf9af0fa0' +
    '22f7077def17abfd3797c0564bab4fbc91666e9def9b97fce34f796789baa48082d122ee42c5a72e5a5110fff70187347b66');
});

// OpenSSL's s_server cannot run DTLS with piped stdio on Windows (it never
// answers, not even its own s_client), so these run on Linux and macOS (CI).
const hasOpenssl = process.platform !== 'win32' && spawnSync('openssl', ['version']).status === 0;

describe.skipIf(!hasOpenssl)('interop with openssl s_server', () => {
  let dir = '';
  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wacable-dtls-'));
    const req = (args: string[]) => {
      const r = spawnSync('openssl', ['req', '-x509', ...args, '-days', '1', '-nodes', '-subj', '/CN=relay'], { cwd: dir });
      assert.equal(r.status, 0, r.stderr?.toString());
    };
    req(['-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-keyout', 'ec.key', '-out', 'ec.crt']);
    req(['-newkey', 'rsa:2048', '-keyout', 'rsa.key', '-out', 'rsa.crt']);
    // s_server only has -no_ems since OpenSSL 3.1; the config option works on 3.0 too (Ubuntu 24.04)
    fs.writeFileSync(path.join(dir, 'no-ems.cnf'), [
      'openssl_conf = init', '[init]', 'ssl_conf = ssl', '[ssl]', 'system_default = defaults', '[defaults]', 'Options = -ExtendedMasterSecret', ''
    ].join('\n'));
  });
  afterAll(() => { if (dir) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); });

  let nextPort = 45100 + Math.floor(Math.random() * 400);

  async function roundTrip(kind: 'ec' | 'rsa', extra: string[], env: Record<string, string> = {}) {
    const port = nextPort++;
    const srv: ChildProcess = spawn('openssl', ['s_server', '-dtls1_2', '-accept', `127.0.0.1:${port}`, '-cert', `${kind}.crt`, '-key', `${kind}.key`, ...extra], { cwd: dir, env: { ...process.env, ...env } });
    let out = '';
    srv.stdout!.on('data', (d) => { out += d; });
    srv.stderr!.on('data', (d) => { out += d; });
    await waitFor(() => /ACCEPT/.test(out), 5000).catch(() => { throw new Error(`s_server did not start:\n${out.slice(0, 1500)}`); });
    const sock = dgram.createSocket('udp4');
    const client = new DtlsClient({ send: (d) => sock.send(d, port, '127.0.0.1') });
    sock.on('message', (m) => client.handleDatagram(m));
    let got = '';
    client.on('data', (d: Buffer) => { got += d.toString(); });
    let received = 0;
    sock.on('message', () => { received++; });
    try {
      await client.connect().catch((e) => { throw new Error(`${e.message}; datagrams back: ${received}; server said:\n${out.slice(0, 1500)}`); });
      client.write(Buffer.from('hello-from-wacable\n'));
      await waitFor(() => out.includes('hello-from-wacable'), 3000);
      srv.stdin!.write('hello-from-openssl\n');
      await waitFor(() => got.includes('hello-from-openssl'), 3000);
      return { suite: client.cipherSuite, ems: (client as any).extendedMasterSecret as boolean };
    } finally {
      client.close();
      sock.close();
      const exited = new Promise((r) => srv.once('exit', r));
      srv.kill();
      await exited;
    }
  }

  test('ECDSA server, client certificate required', async () => {
    const r = await roundTrip('ec', ['-Verify', '1']);
    assert.equal(r.suite, 0xc02b);
    assert.equal(r.ems, true);
  }, 20_000);

  test('RSA server', async () => {
    const r = await roundTrip('rsa', []);
    assert.ok(r.suite === 0xc02f || r.suite === 0xc030);
  }, 20_000);

  test('P-256 key exchange, no extended master secret', async () => {
    const r = await roundTrip('ec', ['-groups', 'P-256'], { OPENSSL_CONF: path.join(dir, 'no-ems.cnf') });
    assert.equal(r.suite, 0xc02b);
    assert.equal(r.ems, false);
  }, 20_000);

  test('AES-256-GCM suite', async () => {
    const r = await roundTrip('ec', ['-cipher', 'ECDHE-ECDSA-AES256-GCM-SHA384']);
    assert.equal(r.suite, 0xc02c);
  }, 20_000);
});

test('handshake times out against a silent peer', async () => {
  const client = new DtlsClient({ send: () => {}, timeoutMs: 300, retransmitMs: 50 });
  let sent = 0;
  (client as any).sendRaw = () => { sent++; };
  await assert.rejects(client.connect(), /timed out/);
  assert.ok(sent >= 3, 'ClientHello retransmitted');
});

async function waitFor(cond: () => boolean, ms: number) {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('waitFor timed out');
    await new Promise((r) => setTimeout(r, 20));
  }
}
