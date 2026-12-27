'use strict';

// Per-agent assignment pings. Each Grok Bot agent owns a webhook-triggered
// routine; OverClaw POSTs to it when a task is assigned so the agent wakes and
// picks the task up. URLs and sender keys live in data/agent-webhooks.json
// (gitignored, chmod 600) and are never returned in full by the API.
//
// Delivery uses https.request with a connect-time dns lookup hook so a name
// cannot be rebound to a private or metadata address after a pre-check.
// Global fetch is not used: this Node build does not export an undici Agent
// dispatcher we can hook. Redirects are not followed.

const fs = require('fs');
const path = require('path');
const dns = require('dns');
const https = require('https');
const net = require('net');

const DEFAULT_PATH = path.join(__dirname, '..', 'data', 'agent-webhooks.json');
const RESERVED_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const FORBIDDEN_HEADERS = new Set([
  'host', 'connection', 'keep-alive', 'proxy-connection',
  'transfer-encoding', 'content-length',
  'te', 'upgrade', 'proxy-authorization', 'trailer',
]);
const BODY_CAP = 8192;
const TIMEOUT_MS = 8000;
// Dedicated agent so HTTP(S)_PROXY / NODE_USE_ENV_PROXY cannot steer the
// CONNECT. proxyEnv: {} means "ignore the process environment."
const webhookHttpsAgent = new https.Agent({ proxyEnv: {} });

function normKey(k) {
  const s = String(k || '').toLowerCase().replace(/[^a-z0-9_-]/g, '');
  if (!s || RESERVED_KEYS.has(s)) return '';
  return s;
}

function emptyMap() {
  return Object.create(null);
}

function hostnameOf(u) {
  let h = String((u && u.hostname) || '');
  if (h.startsWith('[') && h.endsWith(']')) h = h.slice(1, -1);
  return h;
}

function normalizeHost(h) {
  return hostnameOf({ hostname: String(h || '').trim().toLowerCase() });
}

function parseIPv4(addr) {
  if (!net.isIPv4(addr)) return null;
  return addr.split('.').map((n) => Number(n));
}

function ipv4In(addr, prefix, bits) {
  const a = parseIPv4(addr);
  const p = parseIPv4(prefix);
  if (!a || !p) return false;
  const ai = ((a[0] << 24) | (a[1] << 16) | (a[2] << 8) | a[3]) >>> 0;
  const pi = ((p[0] << 24) | (p[1] << 16) | (p[2] << 8) | p[3]) >>> 0;
  const mask = bits === 0 ? 0 : (0xFFFFFFFF << (32 - bits)) >>> 0;
  return (ai & mask) === (pi & mask);
}

function parseIPv6(addr) {
  let s = String(addr || '').toLowerCase();
  const zone = s.indexOf('%');
  if (zone !== -1) s = s.slice(0, zone);
  const dotted = s.match(/:(\d+\.\d+\.\d+\.\d+)$/);
  if (dotted) {
    const v4 = parseIPv4(dotted[1]);
    if (!v4) return null;
    s = s.slice(0, -dotted[1].length)
      + ((v4[0] << 8) | v4[1]).toString(16) + ':' + ((v4[2] << 8) | v4[3]).toString(16);
  }
  const parts = s.split('::');
  if (parts.length > 2) return null;
  const split = (g) => (g ? g.split(':').filter(Boolean).map((x) => parseInt(x, 16)) : []);
  const head = split(parts[0]);
  const tail = parts.length === 2 ? split(parts[1]) : [];
  if (head.concat(tail).some((n) => !Number.isFinite(n) || n < 0 || n > 0xffff)) return null;
  const mid = 8 - head.length - tail.length;
  if (mid < 0) return null;
  if (parts.length === 1 && mid !== 0) return null;
  return head.concat(Array(mid).fill(0), tail);
}

function ipv6In(groups, prefix, bits) {
  const p = parseIPv6(prefix);
  if (!p || !groups) return false;
  let left = bits;
  for (let i = 0; i < 8; i++) {
    if (left <= 0) return true;
    const wbits = Math.min(16, left);
    const mask = wbits === 16 ? 0xffff : (0xffff << (16 - wbits)) & 0xffff;
    if ((groups[i] & mask) !== (p[i] & mask)) return false;
    left -= wbits;
  }
  return true;
}

function mappedIPv4(groups) {
  if (!groups || groups.length !== 8) return null;
  const lastTwo = ((groups[6] << 16) | groups[7]) >>> 0;
  const dotted = [
    (lastTwo >>> 24) & 0xff,
    (lastTwo >>> 16) & 0xff,
    (lastTwo >>> 8) & 0xff,
    lastTwo & 0xff,
  ].join('.');
  // :ffff:x.x.x.x and the :ffff:0:x.x.x.x variant
  if (groups[0] === 0 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0
    && ((groups[4] === 0 && groups[5] === 0xffff) || (groups[4] === 0xffff && groups[5] === 0))) {
    return dotted;
  }
  // Deprecated IPv4-compatible ::x.x.x.x, excluding :: and ::1
  if (groups[0] === 0 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0
    && groups[4] === 0 && groups[5] === 0 && !(groups[6] === 0 && (groups[7] === 0 || groups[7] === 1))) {
    return dotted;
  }
  // NAT64 well-known prefix 64:ff9b::/96
  if (groups[0] === 0x64 && groups[1] === 0xff9b && groups[2] === 0
    && groups[3] === 0 && groups[4] === 0 && groups[5] === 0) {
    return dotted;
  }
  return null;
}

function isBlockedV4(addr) {
  return ipv4In(addr, '127.0.0.0', 8)
    || ipv4In(addr, '10.0.0.0', 8)
    || ipv4In(addr, '172.16.0.0', 12)
    || ipv4In(addr, '192.168.0.0', 16)
    || ipv4In(addr, '169.254.0.0', 16)
    || ipv4In(addr, '100.64.0.0', 10)
    || ipv4In(addr, '0.0.0.0', 8)
    || ipv4In(addr, '224.0.0.0', 4)
    || ipv4In(addr, '240.0.0.0', 4);
}

function isAlwaysBlockedV4(addr) {
  // Even an allowlisted tailnet host must not reach loopback, unspecified,
  // link-local, cloud metadata, multicast, or reserved/broadcast (240/4,
  // including 255.255.255.255).
  return ipv4In(addr, '127.0.0.0', 8)
    || ipv4In(addr, '0.0.0.0', 8)
    || ipv4In(addr, '169.254.0.0', 16)
    || ipv4In(addr, '224.0.0.0', 4)
    || ipv4In(addr, '240.0.0.0', 4);
}

function sixTo4V4(groups) {
  // 2002::/16, next 32 bits are the embedded IPv4 address.
  if (!groups || groups[0] !== 0x2002) return null;
  return [
    (groups[1] >> 8) & 0xff,
    groups[1] & 0xff,
    (groups[2] >> 8) & 0xff,
    groups[2] & 0xff,
  ].join('.');
}

function isTeredo(groups) {
  return !!(groups && groups[0] === 0x2001 && groups[1] === 0);
}

function isMulticastV6(groups) {
  return !!(groups && (groups[0] & 0xff00) === 0xff00);
}

function isAlwaysBlockedV6(groups) {
  if (!groups) return true;
  const isUnspec = groups.every((x) => x === 0);
  const isLoop = groups.every((x, i) => (i === 7 ? x === 1 : x === 0));
  if (isUnspec || isLoop) return true;
  if (ipv6In(groups, 'fe80::', 10)) return true;
  if (isTeredo(groups) || isMulticastV6(groups)) return true;
  const s4 = sixTo4V4(groups);
  // 6to4 is blocked when the embedded IPv4 is itself blocked, including
  // private, loopback, metadata and multicast. An allowlist cannot bypass it.
  if (s4 && isBlockedV4(s4)) return true;
  // AWS IMDS IPv6
  const imds = parseIPv6('fd00:ec2::254');
  if (imds && groups.every((x, i) => x === imds[i])) return true;
  return false;
}

function isBlockedIp(addr) {
  const raw = String(addr || '').trim().toLowerCase();
  if (!raw) return true;
  if (net.isIPv4(raw)) return isBlockedV4(raw);
  const g = parseIPv6(raw);
  if (!g) return true;
  const v4 = mappedIPv4(g);
  if (v4 && isBlockedV4(v4)) return true;
  if (isAlwaysBlockedV6(g)) return true;
  if (ipv6In(g, 'fc00::', 7)) return true;
  return false;
}

function isAlwaysBlockedIp(addr) {
  const raw = String(addr || '').trim().toLowerCase();
  if (!raw) return true;
  if (net.isIPv4(raw)) return isAlwaysBlockedV4(raw);
  const g = parseIPv6(raw);
  if (!g) return true;
  const v4 = mappedIPv4(g);
  if (v4 && isAlwaysBlockedV4(v4)) return true;
  return isAlwaysBlockedV6(g);
}

/** True when a request carried a session or bearer key (legacy routes may not). */
function canFireAgentWebhook(req) {
  return !!req && (req.authVia === 'bearer' || req.authVia === 'session');
}

function allowlistHas(allowlist, value) {
  const n = normalizeHost(value);
  if (!n) return false;
  return (allowlist || []).some((x) => normalizeHost(x) === n);
}

function addressBlocked(addr, { hostname, allowlist } = {}) {
  if (!isBlockedIp(addr)) return false;
  const allowed = allowlistHas(allowlist, hostname) || allowlistHas(allowlist, addr);
  if (!allowed) return true;
  return isAlwaysBlockedIp(addr);
}

function parseWebhookUrl(url) {
  let u;
  try { u = new URL(String(url || '')); } catch { throw new Error('valid webhook URL required'); }
  if (u.protocol !== 'https:') throw new Error('webhook URL must be https');
  if (u.username !== '' || u.password !== '') throw new Error('webhook URL must not include userinfo');
  return u;
}

function assertLiteralSafe(u, allowlist) {
  const host = hostnameOf(u);
  if (net.isIPv4(host) || parseIPv6(host)) {
    if (addressBlocked(host, { hostname: host, allowlist })) {
      const err = new Error('webhook host is not allowed');
      err.code = 'ERR_WEBHOOK_BLOCKED';
      throw err;
    }
  }
}

function lookupAddresses(hostname, lookup, cb) {
  const impl = lookup || dns.lookup;
  impl(hostname, { all: true }, (err, addresses, family) => {
    if (err) return cb(err);
    let list;
    if (Array.isArray(addresses)) {
      list = addresses.map((a) => (typeof a === 'string' ? { address: a } : a));
    } else {
      list = [{ address: addresses, family }];
    }
    cb(null, list);
  });
}

function makeConnectLookup(lookup, allowlist) {
  return (hostname, options, callback) => {
    const cb = typeof options === 'function' ? options : callback;
    const opts = typeof options === 'function' ? {} : { ...options };
    lookupAddresses(hostname, lookup, (err, list) => {
      if (err) return cb(err);
      for (const a of list) {
        if (addressBlocked(a.address, { hostname, allowlist })) {
          const e = new Error('webhook host is not allowed');
          e.code = 'ERR_WEBHOOK_BLOCKED';
          return cb(e);
        }
      }
      if (opts.all) return cb(null, list);
      const first = list[0] || {};
      const addr = first.address;
      const fam = first.family || (net.isIPv6(addr) ? 6 : 4);
      return cb(null, addr, fam);
    });
  };
}

function abortError() {
  const e = new Error('The operation was aborted');
  e.name = 'AbortError';
  return e;
}

function discardBody(res, cap) {
  return new Promise((resolve) => {
    let n = 0;
    const done = () => resolve();
    res.on('data', (chunk) => {
      n += chunk.length;
      if (n > cap) res.destroy();
    });
    res.on('end', done);
    res.on('close', done);
    res.on('error', done);
  });
}

function isRedirect(status) {
  return status >= 300 && status < 400;
}

function postHttps(url, { headers, body, signal, lookup, allowlist, createConnection, tls } = {}) {
  return new Promise((resolve, reject) => {
    const u = parseWebhookUrl(url);
    const host = hostnameOf(u);
    const reqOpts = {
      protocol: 'https:',
      hostname: host,
      port: u.port || 443,
      path: u.pathname + u.search,
      method: 'POST',
      headers: headers || {},
      lookup: makeConnectLookup(lookup, allowlist),
      rejectUnauthorized: tls && tls.rejectUnauthorized === false ? false : true,
    };
    if (tls && tls.ca) reqOpts.ca = tls.ca;
    // Tests may inject createConnection. Production uses a dedicated agent
    // so environment proxy settings cannot steer the socket.
    if (typeof createConnection === 'function') reqOpts.createConnection = createConnection;
    else reqOpts.agent = webhookHttpsAgent;
    const req = https.request(reqOpts, (res) => {
      const status = res.statusCode || 0;
      const finish = () => {
        if (isRedirect(status)) return resolve({ ok: false, redirect: true });
        resolve({ ok: status >= 200 && status < 300 });
      };
      discardBody(res, BODY_CAP).then(finish, finish);
    });
    const onAbort = () => {
      req.destroy(abortError());
    };
    if (signal) {
      if (signal.aborted) {
        req.destroy(abortError());
        return reject(abortError());
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }
    req.on('error', (err) => {
      if (signal) signal.removeEventListener('abort', onAbort);
      if (err && err.name === 'AbortError') return reject(err);
      if (signal && signal.aborted) return reject(abortError());
      reject(err);
    });
    req.on('close', () => { if (signal) signal.removeEventListener('abort', onAbort); });
    req.write(body);
    req.end();
  });
}

class AgentWebhooks {
  constructor(filePath, opts) {
    this.filePath = filePath || process.env.AGENT_WEBHOOKS_PATH || DEFAULT_PATH;
    this.opts = opts && typeof opts === 'object' ? opts : {};
  }

  _allowlist() {
    if (Array.isArray(this.opts.allowlist)) return this.opts.allowlist;
    try {
      const list = require('./instanceConfig').readInstanceConfig().webhookHostAllowlist;
      return Array.isArray(list) ? list : [];
    } catch {
      return [];
    }
  }

  _read() {
    const agents = emptyMap();
    try {
      const d = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
      if (d && d.agents && typeof d.agents === 'object') {
        for (const [k, v] of Object.entries(d.agents)) {
          const key = normKey(k);
          if (!key || !v || typeof v !== 'object' || Array.isArray(v)) continue;
          agents[key] = v;
        }
      }
    } catch { /* missing or invalid file */ }
    return { agents };
  }

  _write(d) {
    const agents = emptyMap();
    const src = (d && d.agents) || emptyMap();
    for (const [k, v] of Object.entries(src)) {
      const key = normKey(k);
      if (!key) continue;
      agents[key] = v;
    }
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    fs.writeFileSync(this.filePath, JSON.stringify({ agents }, null, 2), { mode: 0o600 });
    try { fs.chmodSync(this.filePath, 0o600); } catch { /* best effort */ }
  }

  list() {
    const d = this._read();
    const out = emptyMap();
    for (const [k, v] of Object.entries(d.agents)) {
      let host = '';
      try { host = new URL(v.url).host; } catch { /* ignore */ }
      out[k] = {
        configured: !!v.url,
        host,
        hasSecret: !!v.secret,
        header: v.header || 'Authorization',
        lastStatus: v.lastStatus || null,
        lastAt: v.lastAt || null,
      };
    }
    return out;
  }

  get(agentKey) {
    const key = normKey(agentKey);
    if (!key) return null;
    const agents = this._read().agents;
    return Object.prototype.hasOwnProperty.call(agents, key) ? agents[key] : null;
  }

  set(agentKey, { url, secret, header }) {
    const key = normKey(agentKey);
    if (!key) throw new Error(RESERVED_KEYS.has(String(agentKey || '').toLowerCase())
      ? 'agent key is not allowed'
      : 'agent key required');
    const u = parseWebhookUrl(url);
    assertLiteralSafe(u, this._allowlist());
    let hdr = String(header || '').trim();
    let sec = secret ? String(secret).trim() : '';
    // Forgive pastes: "Authorization: Bearer x", "Bearer x", or a key in the header box.
    const colon = hdr.indexOf(':');
    if (colon > 0) {
      const name = hdr.slice(0, colon).trim();
      const value = hdr.slice(colon + 1).trim();
      if (/^[A-Za-z0-9-]{1,64}$/.test(name) && value) { hdr = name; if (!sec) sec = value; }
    }
    if (hdr && !/^[A-Za-z0-9-]{1,64}$/.test(hdr) || /^(bearer\s|crsr_)/i.test(hdr)) {
      if (!sec) sec = hdr;
      hdr = '';
    }
    if (!hdr) hdr = 'Authorization';
    sec = sec.replace(/^bearer\s+/i, '');
    if (!/^[A-Za-z0-9-]{1,64}$/.test(hdr)) throw new Error('header name is invalid');
    if (FORBIDDEN_HEADERS.has(hdr.toLowerCase())) throw new Error('header name is not allowed');
    const d = this._read();
    const prev = Object.prototype.hasOwnProperty.call(d.agents, key) ? d.agents[key] : {};
    let prevHost = '';
    try { prevHost = prev && prev.url ? new URL(prev.url).host.toLowerCase() : ''; } catch { prevHost = ''; }
    const hostChanged = !!(prevHost && prevHost !== u.host.toLowerCase());
    if (hostChanged && !sec) throw new Error('a new secret is required when the webhook host changes');
    d.agents[key] = {
      url: u.toString(),
      secret: hostChanged ? sec : (sec || (prev.secret || '')),
      header: hdr,
      lastStatus: prev.lastStatus || null,
      lastAt: prev.lastAt || null,
    };
    this._write(d);
    return this.list()[key];
  }

  remove(agentKey) {
    const d = this._read();
    const key = normKey(agentKey);
    if (key && Object.prototype.hasOwnProperty.call(d.agents, key)) delete d.agents[key];
    this._write(d);
  }

  _record(key, status) {
    const norm = normKey(key);
    if (!norm) return;
    const d = this._read();
    if (!Object.prototype.hasOwnProperty.call(d.agents, norm)) return;
    d.agents[norm].lastStatus = status;
    d.agents[norm].lastAt = new Date().toISOString();
    this._write(d);
  }

  /** Chief of Staff key. Defaults to gunny; override with instance.json chiefOfStaffKey. */
  cosKey() {
    try {
      const k = require('./instanceConfig').readInstanceConfig().chiefOfStaffKey;
      if (k) return normKey(k);
    } catch { /* default */ }
    return 'gunny';
  }

  /**
   * Ping the new owner, and also ping the Chief of Staff, unless the owner
   * already is the CoS (no double ping). The owner's payload is unchanged.
   * The CoS payload is the same plus agent (the new owner) and fromSection.
   *
   * @param {object} [opts]
   * @param {boolean} [opts.skipOwner]  Skip the owner ping (e.g. assigned to the operator).
   * @returns {Promise<{ping:object,cosPing:object}>}
   */
  async notifyAssignment(agentKey, payload, fetchImpl, opts = {}) {
    const ownerKey = normKey(agentKey);
    const ping = opts.skipOwner
      ? { sent: false, skipped: 'operator' }
      : await this.notify(ownerKey, payload, fetchImpl);
    const cosKey = this.cosKey();
    if (!cosKey || cosKey === ownerKey) {
      return { ping, cosPing: { sent: false, skipped: 'same as owner' } };
    }
    const cosPayload = Object.assign({}, payload, {
      agent: ownerKey,
      fromSection: payload && payload.fromSection,
    });
    const cosPing = await this.notify(cosKey, cosPayload, fetchImpl);
    return { ping, cosPing };
  }

  _assertResolvedSafe(u) {
    const allowlist = this._allowlist();
    assertLiteralSafe(u, allowlist);
    const host = hostnameOf(u);
    return new Promise((resolve, reject) => {
      lookupAddresses(host, this.opts.lookup, (err, list) => {
        if (err) return reject(err);
        for (const a of list) {
          if (addressBlocked(a.address, { hostname: host, allowlist })) {
            const e = new Error('webhook host is not allowed');
            e.code = 'ERR_WEBHOOK_BLOCKED';
            return reject(e);
          }
        }
        resolve(list);
      });
    });
  }

  /**
   * POST the assignment to the agent's webhook. Never throws.
   * Callers receive only ok/failed (sent, skipped, or a generic error). The
   * target status code and body are not returned.
   * @returns {Promise<{sent:boolean,error?:string,skipped?:string}>}
   */
  async notify(agentKey, payload, fetchImpl) {
    const key = normKey(agentKey);
    if (!key) return { sent: false, skipped: 'no webhook configured' };
    const hook = this.get(key);
    if (!hook || !hook.url) return { sent: false, skipped: 'no webhook configured' };
    let u;
    try { u = parseWebhookUrl(hook.url); } catch {
      this._record(key, 'invalid');
      return { sent: false, error: 'invalid url' };
    }
    try {
      await this._assertResolvedSafe(u);
    } catch (e) {
      this._record(key, 'blocked');
      return { sent: false, error: 'blocked' };
    }
    const headers = { 'Content-Type': 'application/json' };
    const storedHeader = String(hook.header || 'Authorization').trim();
    if (storedHeader && FORBIDDEN_HEADERS.has(storedHeader.toLowerCase())) {
      this._record(key, 'invalid');
      return { sent: false, error: 'invalid header' };
    }
    if (hook.secret) {
      headers[storedHeader] = storedHeader.toLowerCase() === 'authorization'
        ? 'Bearer ' + hook.secret
        : hook.secret;
    }
    const body = JSON.stringify(Object.assign({ source: 'overclaw', event: 'task.assigned', agent: key }, payload));
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
    const fail = (kind) => {
      this._record(key, kind);
      return { sent: false, error: kind };
    };
    try {
      let result;
      if (fetchImpl) {
        const r = await fetchImpl(hook.url, {
          method: 'POST',
          headers,
          body,
          signal: ctrl.signal,
          redirect: 'manual',
        });
        if (r && typeof r.body === 'object' && r.body && typeof r.body.cancel === 'function') {
          try { r.body.cancel(); } catch { /* ignore */ }
        }
        const status = r && typeof r.status === 'number' ? r.status : 0;
        if (isRedirect(status)) result = { ok: false, redirect: true };
        else result = { ok: !!(r && r.ok) };
      } else {
        result = await postHttps(hook.url, {
          headers,
          body,
          signal: ctrl.signal,
          lookup: this.opts.lookup,
          allowlist: this._allowlist(),
          createConnection: this.opts.createConnection,
          tls: this.opts.tls,
        });
      }
      if (result.redirect) return fail('redirect');
      if (!result.ok) return fail('failed');
      this._record(key, 'ok');
      return { sent: true };
    } catch (e) {
      if (e && e.code === 'ERR_WEBHOOK_BLOCKED') return fail('blocked');
      return fail(e && e.name === 'AbortError' ? 'timeout' : 'failed');
    } finally {
      clearTimeout(t);
    }
  }
}

module.exports = AgentWebhooks;
module.exports.isBlockedIp = isBlockedIp;
module.exports.addressBlocked = addressBlocked;
module.exports.parseWebhookUrl = parseWebhookUrl;
module.exports.normKey = normKey;
module.exports.canFireAgentWebhook = canFireAgentWebhook;
module.exports.webhookHttpsAgent = webhookHttpsAgent;
