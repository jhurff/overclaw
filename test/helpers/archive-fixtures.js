'use strict';
// Shared fixtures for the archive tests (not a test file itself).
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');
const { Writable } = require('stream');
const A = require('../../lib/archive');

const GB = 1024 ** 3;
const CHUNK = 64 * 1024; // smallest allowed chunk keeps tests fast
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');

function tmpRoot() { return fs.mkdtempSync(path.join(os.tmpdir(), 'oc-archive-test-')); }

function makeStore({ free = 500 * GB, quota = 10 * 1024 * 1024, brain = null, extra = {} } = {}) {
  const root = tmpRoot();
  const cfg = A.parseConfig({
    root, chunkSize: CHUNK, minFreeBytes: 100 * GB, diskPaths: ['/'],
    agents: { alpha: { quotaBytes: quota }, beta: { quotaBytes: quota, noteDir: 'Custom/{Agent}/Archive' } },
    ...extra,
  });
  const state = { free };
  const store = new A.ArchiveStore(cfg, { freeBytes: () => state.free, brainStore: brain, logger: { warn() {}, log() {} } });
  return { store, root, state };
}

function manifestFor(files) {
  return Buffer.from(JSON.stringify({
    version: 1, root: 'proj', sourceHost: 'host-a', sourcePath: '/work/proj', createdAt: '2026-12-06T00:00:00Z',
    files: files.map(([p, size]) => ({ path: p, type: 'file', size, sha256: 'a'.repeat(64) })),
  }));
}

function fakeBrain() {
  const docs = new Map(); const acts = [];
  return { docs, acts, putDoc(p, c, o) { docs.set(p, { c, o }); return { created: true }; }, logActivity(...a) { acts.push(a); } };
}

async function uploadAll(store, agent, data, { name = 'proj' } = {}) {
  const up = await store.initUpload(agent, { name, size: data.length, sha256: sha(data), sourceHost: 'host-a', sourcePath: '/work/proj' });
  const m = manifestFor([['src/a.txt', 10], ['src/b.bin', 3000], ['README.md', 5]]);
  await store.putManifest(agent, up.uploadId, m, sha(m));
  for (let i = 0; i < up.totalChunks; i++) {
    const c = data.subarray(i * CHUNK, Math.min(data.length, (i + 1) * CHUNK));
    await store.putChunk(agent, up.uploadId, i, Buffer.from(c), sha(c));
  }
  return up;
}

function sink() {
  const parts = [];
  const w = new Writable({ write(c, e, cb) { parts.push(Buffer.from(c)); cb(); } });
  w.data = () => Buffer.concat(parts);
  return w;
}

function appWith(store, actorFor) {
  const app = express();
  app.use(express.json({ limit: '256kb' }));
  const auth = (req, res, next) => { const a = actorFor(req); if (!a) return res.status(401).json({ error: 'Unauthorized' }); req.brainActor = a; next(); };
  A.registerArchiveRoutes(app, { store, auth, express, logger: { warn() {} } });
  return new Promise(resolve => { const srv = app.listen(0, '127.0.0.1', () => resolve(srv)); });
}

module.exports = { GB, CHUNK, sha, tmpRoot, makeStore, manifestFor, fakeBrain, uploadAll, sink, appWith };
