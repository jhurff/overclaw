'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const https = require('https');
const AgentWebhooks = require('../lib/agentWebhooks');
const { isBlockedIp, parseWebhookUrl, canFireAgentWebhook, webhookHttpsAgent } = AgentWebhooks;

const PUBLIC_IP = '8.8.8.8';

function publicLookup(hostname, options, callback) {
  const cb = typeof options === 'function' ? options : callback;
  const opts = typeof options === 'function' ? {} : options || {};
  const addr = { address: PUBLIC_IP, family: 4 };
  if (opts.all) return cb(null, [addr]);
  return cb(null, addr.address, addr.family);
}

function lookupTo(address, family) {
  return (hostname, options, callback) => {
    const cb = typeof options === 'function' ? options : callback;
    const opts = typeof options === 'function' ? {} : options || {};
    const addr = { address, family: family || (String(address).includes(':') ? 6 : 4) };
    if (opts.all) return cb(null, [addr]);
    return cb(null, addr.address, addr.family);
  };
}

function hooks(extra) {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'oc-wh-')), 'hooks.json');
  const w = new AgentWebhooks(f, { lookup: publicLookup, ...(extra || {}) });
  return { f, w };
}

test('stores webhook, masks secret, posts with bearer header', async () => {
  const { f, w } = hooks();
  assert.throws(() => w.set('alpha', { url: 'http://x.test/h' }), /https/);
  w.set('Alpha', { url: 'https://hooks.example/abc', secret: 's3cret' });
  const listed = w.list();
  assert.equal(listed.alpha.hasSecret, true);
  assert.equal(JSON.stringify(listed).includes('s3cret'), false);
  assert.equal((fs.statSync(f).mode & 0o777), 0o600);
  let seen;
  const r = await w.notify('alpha', { taskId: 'TASK-1' }, async (url, opts) => { seen = { url, opts }; return { ok: true, status: 200 }; });
  assert.equal(r.sent, true);
  assert.equal(r.status, undefined);
  assert.equal(seen.opts.headers.Authorization, 'Bearer s3cret');
  assert.equal(seen.opts.redirect, 'manual');
  assert.equal(JSON.parse(seen.opts.body).taskId, 'TASK-1');
  w.set('alpha', { url: 'https://hooks.example/abc', secret: '' });
  assert.equal(w.get('alpha').secret, 's3cret');
  assert.deepEqual(await w.notify('other', {}), { sent: false, skipped: 'no webhook configured' });
});

test('forgives key pasted into header box or with Bearer prefix', () => {
  const { w } = hooks();
  w.set('lead', { url: 'https://h.example/x', header: 'Bearer crsr_abc123' });
  assert.deepEqual([w.get('lead').header, w.get('lead').secret], ['Authorization', 'crsr_abc123']);
  w.set('lead', { url: 'https://h.example/x', header: 'crsr_zzz' });
  assert.equal(w.get('lead').secret, 'crsr_zzz');
  w.set('lead', { url: 'https://h.example/x', header: 'Authorization: Bearer crsr_q' });
  assert.equal(w.get('lead').secret, 'crsr_q');
  w.set('lead', { url: 'https://h.example/x', secret: 'Bearer crsr_s', header: 'Authorization' });
  assert.equal(w.get('lead').secret, 'crsr_s');
});

test('notifyAssignment pings the owner and the chief, and does not double-ping the chief', async () => {
  const { w } = hooks();
  w.set('alpha', { url: 'https://hooks.example/alpha', secret: 'aaaa' });
  w.set('gunny', { url: 'https://hooks.example/chief', secret: 'cccc' });
  const sent = [];
  const fake = async (url, opts) => {
    sent.push({ url, body: JSON.parse(opts.body), redirect: opts.redirect });
    return { ok: true, status: 200 };
  };
  const payload = { taskId: 'TASK-1', title: 'A task', fromSection: 'inProgress' };
  const r = await w.notifyAssignment('alpha', payload, fake);
  assert.equal(r.ping.sent, true);
  assert.equal(r.cosPing.sent, true);
  assert.equal(sent.length, 2);
  assert.equal(sent[0].url, 'https://hooks.example/alpha');
  assert.equal(sent[0].body.agent, 'alpha');
  assert.equal(sent[0].body.taskId, 'TASK-1');
  assert.equal(sent[0].body.fromSection, 'inProgress');
  assert.equal(sent[0].body.event, 'task.assigned');
  assert.equal(sent[0].redirect, 'manual');
  assert.equal(sent[1].url, 'https://hooks.example/chief');
  assert.equal(sent[1].body.agent, 'alpha');
  assert.equal(sent[1].body.taskId, 'TASK-1');
  assert.equal(sent[1].body.fromSection, 'inProgress');
  assert.equal(sent[1].body.title, 'A task');

  sent.length = 0;
  const g = await w.notifyAssignment('gunny', payload, fake);
  assert.equal(g.ping.sent, true);
  assert.equal(g.cosPing.skipped, 'same as owner');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].url, 'https://hooks.example/chief');
  assert.equal(sent[0].body.agent, 'gunny');
});

test('notifyAssignment skipOwner still pings the chief', async () => {
  const { w } = hooks();
  w.set('gunny', { url: 'https://hooks.example/chief', secret: 'cccc' });
  const sent = [];
  const fake = async (url, opts) => {
    sent.push({ url, body: JSON.parse(opts.body) });
    return { ok: true, status: 200 };
  };
  const r = await w.notifyAssignment('operator', { taskId: 'TASK-2', fromSection: 'inbox' }, fake, { skipOwner: true });
  assert.equal(r.ping.skipped, 'operator');
  assert.equal(r.cosPing.sent, true);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].body.agent, 'operator');
  assert.equal(sent[0].body.fromSection, 'inbox');
});

test('isBlockedIp covers private, metadata, CGNAT, ULA, and mapped forms', () => {
  const blocked = [
    '127.0.0.1', '127.255.255.255', 'localhost-is-not-an-ip',
    '10.0.0.1', '10.255.0.1',
    '172.16.0.1', '172.31.255.1',
    '192.168.0.1', '192.168.255.255',
    '169.254.0.1', '169.254.169.254',
    '100.64.0.1', '100.127.255.255',
    '0.0.0.0', '0.1.2.3',
    '::1', '::', 'fe80::1', 'fc00::1', 'fd00::1', 'fd00:ec2::254',
    '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:10.0.0.1',
    '::ffff:192.168.1.1', '::ffff:169.254.169.254', '::ffff:100.64.0.1',
    '::ffff:0.0.0.0', '::ffff:172.16.0.1',
    '64:ff9b::10.0.0.1', '64:ff9b::7f00:1',
  ];
  for (const ip of blocked) {
    if (ip === 'localhost-is-not-an-ip') {
      assert.equal(isBlockedIp(ip), true, ip);
      continue;
    }
    assert.equal(isBlockedIp(ip), true, ip);
  }
  assert.equal(isBlockedIp('8.8.8.8'), false);
  assert.equal(isBlockedIp('1.1.1.1'), false);
  assert.equal(isBlockedIp('2001:4860:4860::8888'), false);
  assert.equal(isBlockedIp('::ffff:8.8.8.8'), false);
  // 6to4 embeddings of a private or loopback v4 are blocked; a public 6to4 is not.
  assert.equal(isBlockedIp('2002:7f00:1::'), true);
  assert.equal(isBlockedIp('2002:a00:1::'), true);
  assert.equal(isBlockedIp('2002:c0a8:1::'), true);
  assert.equal(isBlockedIp('2002:a9fe:a9fe::'), true);
  assert.equal(isBlockedIp('2002:808:808::'), false);
  // Teredo 2001::/32 is blocked; 2001:db8::/32 (documentation) is not.
  assert.equal(isBlockedIp('2001::'), true);
  assert.equal(isBlockedIp('2001:0:4136:e378:8000:63bf:3fff:fdd2'), true);
  assert.equal(isBlockedIp('2001:db8::1'), false);
  // Multicast and multicast embeddings
  assert.equal(isBlockedIp('224.0.0.1'), true);
  assert.equal(isBlockedIp('239.255.255.255'), true);
  assert.equal(isBlockedIp('ff02::1'), true);
  assert.equal(isBlockedIp('ff00::1'), true);
  assert.equal(isBlockedIp('::ffff:224.0.0.1'), true);
  assert.equal(isBlockedIp('2002:e000:1::'), true);
  // Reserved 240/4 and broadcast, including mapped and 6to4 embeddings
  assert.equal(isBlockedIp('255.255.255.255'), true);
  assert.equal(isBlockedIp('240.0.0.1'), true);
  assert.equal(isBlockedIp('241.1.1.1'), true);
  assert.equal(isBlockedIp('::ffff:255.255.255.255'), true);
  assert.equal(isBlockedIp('::ffff:240.0.0.1'), true);
  assert.equal(isBlockedIp('2002:ffff:ffff::'), true);
  assert.equal(isBlockedIp('2002:f000:1::'), true);
});

test('set rejects userinfo, private literals, and IPv6-mapped literals', () => {
  const { w } = hooks();
  const bad = [
    ['https://user:pass@hooks.example/x', /userinfo/],
    ['https://user@hooks.example/x', /userinfo/],
    ['https://127.0.0.1/x', /not allowed/],
    ['https://localhost/x', /not allowed|ENOTFOUND|blocked/], // hostname, checked on notify; literal path uses 127 after URL parse? localhost is a name
    ['https://[::1]/x', /not allowed/],
    ['https://[::ffff:127.0.0.1]/x', /not allowed/],
    ['https://[::ffff:7f00:1]/x', /not allowed/],
    ['https://[fd00::1]/x', /not allowed/],
    ['https://[fe80::1]/x', /not allowed/],
    ['https://169.254.169.254/x', /not allowed/],
    ['https://10.1.2.3/hook', /not allowed/],
    ['https://192.168.1.9/hook', /not allowed/],
    ['https://172.16.4.4/hook', /not allowed/],
    ['https://100.64.0.5/hook', /not allowed/],
    ['https://0.0.0.0/hook', /not allowed/],
    ['https://255.255.255.255/hook', /not allowed/],
    ['https://240.0.0.1/hook', /not allowed/],
    ['https://[::ffff:255.255.255.255]/hook', /not allowed/],
    ['https://[::]/x', /not allowed/],
    ['https://2130706433/x', /not allowed/],
    ['https://0x7f000001/x', /not allowed/],
  ];
  for (const [url, re] of bad) {
    if (url === 'https://localhost/x') {
      // Name, not a literal. set() allows it; notify must block.
      w.set('tmp', { url, secret: 's' });
      continue;
    }
    assert.throws(() => w.set('tmp', { url, secret: 's' }), re, url);
  }
});

test('notify blocks localhost and names that resolve to private or metadata IPs', async () => {
  const cases = [
    ['127.0.0.1', 4],
    ['10.0.0.8', 4],
    ['192.168.10.2', 4],
    ['172.16.0.9', 4],
    ['169.254.169.254', 4],
    ['100.64.1.1', 4],
    ['0.0.0.1', 4],
    ['::1', 6],
    ['::ffff:127.0.0.1', 6],
    ['::ffff:169.254.169.254', 6],
    ['fd00::1', 6],
    ['fe80::1', 6],
    ['fd00:ec2::254', 6],
  ];
  for (const [addr, family] of cases) {
    const { w } = hooks({ lookup: lookupTo(addr, family) });
    w.set('alpha', { url: 'https://hooks.example/x', secret: 's' });
    let called = false;
    const r = await w.notify('alpha', { taskId: 'T' }, async () => { called = true; return { ok: true, status: 200 }; });
    assert.equal(r.sent, false, addr);
    assert.equal(r.error, 'blocked', addr);
    assert.equal(r.status, undefined, addr);
    assert.equal(called, false, addr);
  }

  const { w } = hooks({ lookup: lookupTo('127.0.0.1', 4) });
  w.set('alpha', { url: 'https://localhost/hook', secret: 's' });
  const r = await w.notify('alpha', {});
  assert.equal(r.sent, false);
  assert.equal(r.error, 'blocked');
});

test('notify refuses a redirect to loopback and does not follow it', async () => {
  const { w } = hooks();
  w.set('alpha', { url: 'https://hooks.example/x', secret: 's' });
  let seen;
  const r = await w.notify('alpha', { taskId: 'T' }, async (url, opts) => {
    seen = opts;
    return { ok: false, status: 307, headers: { location: 'http://127.0.0.1/steal' } };
  });
  assert.equal(seen.redirect, 'manual');
  assert.equal(r.sent, false);
  assert.equal(r.error, 'redirect');
  assert.equal(r.status, undefined);
});

test('host change clears the stored secret and requires a new one', () => {
  const { w } = hooks();
  w.set('alpha', { url: 'https://hooks.example/a', secret: 'old-secret' });
  assert.throws(
    () => w.set('alpha', { url: 'https://other.example/a', secret: '' }),
    /new secret is required/,
  );
  assert.equal(w.get('alpha').secret, 'old-secret');
  assert.equal(w.get('alpha').url, 'https://hooks.example/a');
  w.set('alpha', { url: 'https://other.example/a', secret: 'new-secret' });
  assert.equal(w.get('alpha').secret, 'new-secret');
  assert.equal(w.get('alpha').url, 'https://other.example/a');
  // Same host, blank secret keeps the current secret. Path changes are fine.
  w.set('alpha', { url: 'https://other.example/b', secret: '' });
  assert.equal(w.get('alpha').secret, 'new-secret');
  assert.equal(JSON.stringify(w.list()).includes('new-secret'), false);
});

test('reserved keys are rejected and do not pollute Object.prototype', () => {
  const { w, f } = hooks();
  for (const key of ['__proto__', 'constructor', 'prototype', 'Constructor']) {
    assert.throws(() => w.set(key, { url: 'https://hooks.example/x', secret: 's' }), /not allowed|required/);
    assert.equal(w.get(key), null);
  }
  assert.equal(Object.prototype.polluted, undefined);
  assert.equal(Object.prototype.lastStatus, undefined);
  assert.equal({}.lastStatus, undefined);

  // A crafted file with reserved keys must not become a live hook or pollute.
  fs.writeFileSync(f, JSON.stringify({
    agents: {
      constructor: { url: 'https://hooks.example/c', secret: 'x' },
      __proto__: { url: 'https://hooks.example/p', secret: 'y', lastStatus: 'polluted' },
      prototype: { url: 'https://hooks.example/t', secret: 'z' },
      alpha: { url: 'https://hooks.example/a', secret: 'ok' },
    },
  }));
  const listed = w.list();
  assert.equal(listed.alpha.configured, true);
  assert.equal(listed.constructor, undefined);
  assert.equal(Object.prototype.hasOwnProperty.call(listed, 'constructor'), false);
  assert.equal(w.get('constructor'), null);
  assert.equal(Object.prototype.lastStatus, undefined);
  assert.equal(Object.prototype.url, undefined);
});

test('a public https hook still works through the real connector with mocked DNS', async () => {
  const { key, cert } = makeSelfSignedCert();
  let hit = 0;
  const server = https.createServer({ key, cert }, (req, res) => {
    hit += 1;
    assert.equal(req.method, 'POST');
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{"ok":true}');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    const { w } = hooks({
      tls: { rejectUnauthorized: false, ca: cert },
      createConnection: (opts, callback) => {
        // IP check already ran against the public lookup result. Connect to the
        // local server without dialing the public address.
        const sock = require('tls').connect({
          host: '127.0.0.1',
          port,
          servername: 'hooks.example',
          rejectUnauthorized: false,
          ca: cert,
        }, function onConnect() { if (callback) callback(null, sock); });
        sock.on('error', (err) => { if (callback) callback(err); });
        return sock;
      },
    });
    w.set('alpha', { url: 'https://hooks.example/hook', secret: 's3cret' });
    const r = await w.notify('alpha', { taskId: 'TASK-9' });
    assert.equal(r.sent, true);
    assert.equal(r.status, undefined);
    assert.equal(hit, 1);
    assert.equal(w.get('alpha').lastStatus, 'ok');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('allowlist permits a tailnet host but still blocks loopback and metadata', async () => {
  const { w } = hooks({
    allowlist: ['tailnet-host.example'],
    lookup: lookupTo('100.64.1.20', 4),
  });
  w.set('alpha', { url: 'https://tailnet-host.example/h', secret: 's' });
  const ok = await w.notify('alpha', { taskId: 'T' }, async () => ({ ok: true, status: 200 }));
  assert.equal(ok.sent, true);

  const loop = hooks({
    allowlist: ['tailnet-host.example'],
    lookup: lookupTo('127.0.0.1', 4),
  });
  loop.w.set('alpha', { url: 'https://tailnet-host.example/h', secret: 's' });
  const blockedLoop = await loop.w.notify('alpha', {}, async () => ({ ok: true, status: 200 }));
  assert.equal(blockedLoop.error, 'blocked');

  const meta = hooks({
    allowlist: ['tailnet-host.example'],
    lookup: lookupTo('169.254.169.254', 4),
  });
  meta.w.set('alpha', { url: 'https://tailnet-host.example/h', secret: 's' });
  const blockedMeta = await meta.w.notify('alpha', {}, async () => ({ ok: true, status: 200 }));
  assert.equal(blockedMeta.error, 'blocked');
});

test('set rejects a custom Host header and other hop-by-hop or length headers', () => {
  const { w } = hooks();
  const forbidden = [
    'Host', 'host', 'Host: hooks.example',
    'Connection', 'connection', 'CONNECTION',
    'Keep-Alive', 'keep-alive', 'KEEP-ALIVE',
    'Proxy-Connection', 'proxy-connection',
    'Transfer-Encoding', 'transfer-encoding',
    'Content-Length', 'content-length',
    'TE', 'te',
    'Upgrade', 'upgrade',
    'Proxy-Authorization', 'proxy-authorization',
    'Trailer', 'trailer',
    'Trailer: x',
  ];
  for (const header of forbidden) {
    assert.throws(() => w.set('alpha', { url: 'https://hooks.example/x', secret: 's', header }), /not allowed/, header);
  }
  w.set('alpha', { url: 'https://hooks.example/x', secret: 's', header: 'Authorization' });
  assert.equal(w.get('alpha').header, 'Authorization');
  w.set('alpha', { url: 'https://hooks.example/x', secret: 's', header: 'X-Webhook-Key' });
  assert.equal(w.get('alpha').header, 'X-Webhook-Key');
});

test('notify refuses a stored forbidden header and does not send it', async () => {
  const { w, f } = hooks();
  for (const header of ['Host', 'Connection', 'Keep-Alive', 'Proxy-Connection', 'Transfer-Encoding', 'Content-Length']) {
    fs.writeFileSync(f, JSON.stringify({
      agents: { alpha: { url: 'https://hooks.example/x', secret: 's3cret', header } },
    }));
    let called = false;
    const r = await w.notify('alpha', { taskId: 'T' }, async () => {
      called = true;
      return { ok: true, status: 200 };
    });
    assert.equal(r.sent, false, header);
    assert.equal(r.error, 'invalid header', header);
    assert.equal(called, false, header);
    assert.equal(JSON.stringify(w.list()).includes('s3cret'), false, header);
  }
  // A stored allowed header still sends.
  fs.writeFileSync(f, JSON.stringify({
    agents: { alpha: { url: 'https://hooks.example/x', secret: 's3cret', header: 'Authorization' } },
  }));
  let seen;
  const ok = await w.notify('alpha', { taskId: 'T' }, async (url, opts) => {
    seen = opts;
    return { ok: true, status: 200 };
  });
  assert.equal(ok.sent, true);
  assert.equal(seen.headers.Authorization, 'Bearer s3cret');
});

test('webhook HTTPS agent ignores environment proxies', () => {
  assert.ok(webhookHttpsAgent);
  assert.deepEqual(webhookHttpsAgent.options.proxyEnv, {});
});

test('canFireAgentWebhook is true only for a session or bearer key', () => {
  assert.equal(canFireAgentWebhook(null), false);
  assert.equal(canFireAgentWebhook({}), false);
  assert.equal(canFireAgentWebhook({ authVia: 'legacy' }), false);
  assert.equal(canFireAgentWebhook({ authVia: 'bearer' }), true);
  assert.equal(canFireAgentWebhook({ authVia: 'session' }), true);
});

test('allowlist cannot bypass 6to4 private embeddings, Teredo, or multicast', async () => {
  for (const [addr, family] of [
    ['2002:7f00:1::', 6],
    ['2002:a00:1::', 6],
    ['2001::1', 6],
    ['ff02::1', 6],
    ['224.0.0.1', 4],
    ['255.255.255.255', 4],
    ['240.0.0.1', 4],
    ['::ffff:255.255.255.255', 6],
    ['2002:ffff:ffff::', 6],
  ]) {
    const { w } = hooks({
      allowlist: ['tailnet-host.example'],
      lookup: lookupTo(addr, family),
    });
    w.set('alpha', { url: 'https://tailnet-host.example/h', secret: 's' });
    const r = await w.notify('alpha', {}, async () => ({ ok: true, status: 200 }));
    assert.equal(r.error, 'blocked', addr);
  }
});

test('parseWebhookUrl rejects http and userinfo and keeps a normal https URL', () => {
  assert.throws(() => parseWebhookUrl('http://hooks.example/x'), /https/);
  assert.throws(() => parseWebhookUrl('https://user:pass@hooks.example/x'), /userinfo/);
  const u = parseWebhookUrl('https://hooks.example/x');
  assert.equal(u.hostname, 'hooks.example');
});

// Self-signed certificate for the local TLS integration test only.
function makeSelfSignedCert() {
  const { spawnSync } = require('child_process');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-wh-cert-'));
  const keyPath = path.join(dir, 'key.pem');
  const certPath = path.join(dir, 'cert.pem');
  const gen = spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes',
    '-keyout', keyPath, '-out', certPath, '-days', '1', '-subj', '/CN=hooks.example'], { encoding: 'utf8' });
  if (gen.status !== 0) {
    throw new Error('openssl failed to issue a test certificate: ' + (gen.stderr || gen.stdout || gen.status));
  }
  return { key: fs.readFileSync(keyPath), cert: fs.readFileSync(certPath) };
}
