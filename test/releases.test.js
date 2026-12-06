'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const path = require('path');
const ejs = require('ejs');
const R = require('../lib/releases');

const REGISTRY = {
  version: 1,
  refreshSeconds: 60,
  commitLimit: 2,
  apps: [{
    id: 'demo', name: 'Demo', repo: 'Acme/demo', private: true, deployBranch: 'main', deployWorkflow: 'deploy.yml',
    releaseTagPattern: '^v[0-9]+$',
    services: [
      { id: 'web', name: 'web', role: 'Web', cloudRun: { project: 'acme-prod', region: 'us-central1', service: 'web-acme-prod' } },
      { id: 'api', name: 'api', cloudRun: { project: 'acme-prod', region: 'us-central1', service: 'api-acme-prod' },
        probe: { url: 'https://api.example.com/', revisionPath: 'debug.revision', versionPath: 'version' } },
    ],
  }],
};

const GH = {
  commits: [
    { sha: 'a'.repeat(40), html_url: 'https://github.com/Acme/demo/commit/a', commit: { message: 'fix: one\n\nbody', author: { name: 'Ann', date: '2026-12-02T11:00:00Z' } } },
    { sha: 'b'.repeat(40), commit: { message: 'feat: two', author: { name: 'Bo', date: '2026-12-02T10:00:00Z' } } },
  ],
  releases: [
    { tag_name: 'draft1', draft: true },
    { tag_name: 'v300', name: 'Release v300', draft: false, target_commitish: 'main', published_at: '2026-12-02T11:56:47Z', html_url: 'https://github.com/Acme/demo/releases/tag/v300' },
    { tag_name: 'v298', draft: false },
  ],
  tags: [{ name: 'v300', commit: { sha: 'c'.repeat(40) } }, { name: 'v298', commit: { sha: 'd'.repeat(40) } }],
  runs: { workflow_runs: [
    { id: 11, html_url: 'https://github.com/Acme/demo/actions/runs/11', head_sha: 'c'.repeat(40), conclusion: 'success', event: 'push', updated_at: '2026-12-02T11:56:53Z' },
    { id: 10, html_url: 'https://github.com/Acme/demo/actions/runs/10', head_sha: 'd'.repeat(40), conclusion: 'success', event: 'push', updated_at: '2026-12-02T11:07:14Z' },
  ] },
};

function fakeGithub({ hasToken = true, fail = null } = {}) {
  const calls = [];
  return {
    calls,
    hasToken,
    async get(p) {
      calls.push(p);
      if (fail) { const e = new Error('x'); e.status = fail; throw e; }
      if (p.includes('/commits')) return GH.commits;
      if (p.includes('/releases')) return GH.releases;
      if (p.includes('/tags')) return GH.tags;
      if (p.includes('/actions/workflows/')) return GH.runs;
      throw new Error('unexpected ' + p);
    },
  };
}

const rev = (name, created, ready = true, image = 'us-docker.pkg.dev/p/r/img@sha256:' + 'e'.repeat(64)) => ({
  metadata: { name, creationTimestamp: created },
  spec: { containers: [{ image }] },
  status: { conditions: [{ type: 'Ready', status: ready ? 'True' : 'False' }] },
});

const CR_SERVICE = { status: { traffic: [{ revisionName: 'web-acme-prod-00003-ccc', percent: 100 }], latestReadyRevisionName: 'web-acme-prod-00003-ccc' } };
const CR_REVS = [
  rev('web-acme-prod-00001-aaa', '2026-12-01T10:00:00Z'),
  rev('web-acme-prod-00003-ccc', '2026-12-03T10:00:00Z'),
  rev('web-acme-prod-00002-bbb', '2026-12-02T10:00:00Z'),
  rev('web-acme-prod-00004-bad', '2026-12-04T10:00:00Z', false),
];

test('parseRegistry normalises a valid registry', () => {
  const reg = R.parseRegistry(REGISTRY);
  assert.equal(reg.refreshSeconds, 60);
  assert.equal(reg.commitLimit, 2);
  assert.equal(reg.apps[0].services.length, 2);
  assert.equal(reg.apps[0].services[1].probe.revisionPath, 'debug.revision');
  assert.equal(R.parseRegistry(JSON.stringify(REGISTRY)).apps[0].repo, 'Acme/demo');
});

test('parseRegistry rejects bad ids, repos, flags and probes', () => {
  const clone = () => JSON.parse(JSON.stringify(REGISTRY));
  const bad = (mut) => { const r = clone(); mut(r); assert.throws(() => R.parseRegistry(r), R.RegistryError); };
  bad(r => { r.version = 2; });
  bad(r => { r.apps = {}; });
  bad(r => { r.apps[0].repo = 'not a repo'; });
  bad(r => { r.apps[0].id = 'Bad Id'; });
  bad(r => { r.apps[0].deployBranch = '--upload-pack=x'; });
  bad(r => { r.apps[0].deployWorkflow = '../x.yml'; });
  bad(r => { r.apps[0].releaseTagPattern = '('; });
  bad(r => { r.apps[0].services[0].cloudRun.service = 'x; rm -rf /'; });
  bad(r => { r.apps[0].services[1].id = 'web'; });
  bad(r => { r.apps[0].services[1].probe.url = 'http://insecure.example.com/'; });
  bad(r => { r.apps[0].services[1].probe.revisionPath = 'a..b'; });
  bad(r => { r.apps.push(r.apps[0]); });
  assert.throws(() => R.parseRegistry('{nope'), R.RegistryError);
});

test('refresh and commit limits are clamped', () => {
  const r = clone2({ refreshSeconds: 1, commitLimit: 999 });
  assert.equal(R.parseRegistry(r).refreshSeconds, 30);
  assert.equal(R.parseRegistry(r).commitLimit, 20);
  function clone2(extra) { return { ...JSON.parse(JSON.stringify(REGISTRY)), ...extra }; }
});

test('the shipped registry is valid and seeds Here2Fish app, api and admin', () => {
  const reg = R.loadRegistry();
  const app = reg.apps.find(a => a.repo === 'Here2Fish/here2fish');
  assert.ok(app);
  assert.deepEqual(app.services.map(s => s.id).sort(), ['admin', 'api', 'app']);
  for (const s of app.services) {
    assert.equal(s.cloudRun.project, 'here2fish-prod');
    assert.equal(s.cloudRun.region, 'us-central1');
    assert.equal(s.cloudRun.service, `${s.id}-here2fish-prod`);
  }
});

test('pickRevisions finds the serving revision and the previous ready one', () => {
  const out = R.pickRevisions(CR_SERVICE, CR_REVS);
  assert.equal(out.live.revision, 'web-acme-prod-00003-ccc');
  assert.equal(out.live.trafficPercent, 100);
  assert.equal(out.live.image, 'img@sha256:' + 'e'.repeat(12));
  assert.equal(out.rollback.revision, 'web-acme-prod-00002-bbb');
  assert.equal(out.rollback.from, 'previous ready revision');
});

test('pickRevisions prefers a rollback tag and ignores 0% tagged entries as serving', () => {
  const svc = { status: { traffic: [
    { revisionName: 'web-acme-prod-00001-aaa', percent: 0, tag: 'rollback' },
    { revisionName: 'web-acme-prod-00003-ccc', percent: 100 },
  ] } };
  const out = R.pickRevisions(svc, CR_REVS);
  assert.equal(out.live.revision, 'web-acme-prod-00003-ccc');
  assert.equal(out.rollback.revision, 'web-acme-prod-00001-aaa');
  assert.equal(out.rollback.from, 'rollback tag');
});

test('pickRevisions copes with no serving revision', () => {
  const out = R.pickRevisions({ status: {} }, []);
  assert.equal(out.live, null);
  assert.equal(out.rollback, null);
});

function trackerWith(opts = {}) {
  let t = opts.t || 1000000;
  const github = opts.github || fakeGithub();
  const gcloudCalls = [];
  const gcloud = opts.gcloud || (async (args) => {
    gcloudCalls.push(args);
    if (args[1] === 'services') return CR_SERVICE;
    return CR_REVS;
  });
  const fetchImpl = opts.fetchImpl || (async () => ({ ok: true, json: async () => ({ version: '1.0.120', debug: { revision: 'api-acme-prod-00129-sft' } }) }));
  const tracker = R.createReleaseTracker({
    registry: R.parseRegistry(REGISTRY), github, gcloud, fetchImpl, now: () => t, logger: { warn() {}, log() {} },
  });
  return { tracker, github, gcloudCalls, advance: (ms) => { t += ms; } };
}

test('snapshot has the full API shape with mocked GitHub and Cloud Run', async () => {
  const { tracker, gcloudCalls } = trackerWith();
  const snap = await tracker.getSnapshot();
  assert.equal(snap.refreshSeconds, 60);
  assert.ok(Date.parse(snap.generatedAt));
  const app = snap.apps[0];
  assert.equal(app.repo, 'Acme/demo');
  assert.equal(app.github.ok, true);
  assert.equal(app.github.commits.length, 2);
  assert.deepEqual(Object.keys(app.github.commits[0]).sort(), ['author', 'date', 'message', 'sha', 'short', 'url']);
  assert.equal(app.github.commits[0].message, 'fix: one');
  assert.equal(app.github.commits[0].short, 'aaaaaaa');
  assert.equal(app.github.release.tag, 'v300');
  assert.equal(app.github.release.sha, 'c'.repeat(40));
  assert.equal(app.github.deploy.id, 11);
  assert.equal(app.github.deploy.sha, 'c'.repeat(40));
  assert.equal(app.github.previousDeploy.id, 10);
  const web = app.services.find(s => s.id === 'web');
  assert.equal(web.revisionStatus, 'ok');
  assert.equal(web.live.revision, 'web-acme-prod-00003-ccc');
  assert.equal(web.rollback.revision, 'web-acme-prod-00002-bbb');
  assert.equal(web.rollbackFallback, null);
  assert.ok(gcloudCalls.every(a => a[0] === 'run' && ['describe', 'list'].includes(a[2])));
});

test('results are cached for the refresh window and refreshed after it', async () => {
  const { tracker, github, advance } = trackerWith();
  const a = await tracker.getSnapshot();
  const callsAfterFirst = github.calls.length;
  const b = await tracker.getSnapshot();
  assert.equal(github.calls.length, callsAfterFirst);
  assert.equal(b.cached, true);
  assert.equal(a.generatedAt, b.generatedAt);
  advance(61000);
  const c = await tracker.getSnapshot();
  assert.ok(github.calls.length > callsAfterFirst);
  assert.equal(c.cached, false);
});

test('concurrent requests share one refresh', async () => {
  const { tracker, github } = trackerWith();
  await Promise.all([tracker.getSnapshot(), tracker.getSnapshot(), tracker.getSnapshot()]);
  assert.equal(github.calls.length, 4);
});

test('no GitHub token on a private repo reports no read credential and makes no GitHub call', async () => {
  const { tracker, github } = trackerWith({ github: fakeGithub({ hasToken: false }) });
  const app = (await tracker.getSnapshot()).apps[0];
  assert.equal(github.calls.length, 0);
  assert.equal(app.github.ok, false);
  assert.deepEqual(app.github.errors, [R.NO_CREDENTIAL]);
  assert.equal(app.github.commits.length, 0);
  assert.equal(app.github.release, null);
  assert.equal(app.github.deploy, null);
});

test('a GitHub 404 with a token is reported without leaking details', async () => {
  const { tracker } = trackerWith({ github: fakeGithub({ fail: 404 }) });
  const app = (await tracker.getSnapshot()).apps[0];
  assert.equal(app.github.ok, false);
  assert.ok(app.github.errors.length > 0);
  assert.ok(app.github.errors.every(e => e.includes('token cannot read this repo')));
});

test('Cloud Run unavailable falls back to the public probe and the previous deploy', async () => {
  const gcloud = async () => { const e = new Error('gcloud failed'); e.code = 'ENOENT'; throw e; };
  const { tracker } = trackerWith({ gcloud });
  const app = (await tracker.getSnapshot()).apps[0];
  const web = app.services.find(s => s.id === 'web');
  const api = app.services.find(s => s.id === 'api');
  assert.equal(web.revisionStatus, 'unavailable');
  assert.ok(web.revisionNote.startsWith(R.NO_CREDENTIAL));
  assert.equal(web.live, null);
  assert.equal(web.probe, null);
  assert.equal(web.rollbackFallback.sha, 'd'.repeat(40));
  assert.equal(api.revisionStatus, 'unavailable');
  assert.equal(api.probe.revision, 'api-acme-prod-00129-sft');
  assert.equal(api.probe.version, '1.0.120');
  assert.equal(api.probe.source, 'public probe');
});

test('a failing refresh serves the last good snapshot as stale', async () => {
  let fail = false;
  const github = fakeGithub();
  const orig = github.get;
  github.get = async (p) => { if (fail) throw new Error('boom'); return orig(p); };
  const gcloud = async (args) => { if (fail) throw new Error('boom'); return args[1] === 'services' ? CR_SERVICE : CR_REVS; };
  const { tracker, advance } = trackerWith({ github, gcloud });
  const first = await tracker.getSnapshot();
  assert.equal(first.apps[0].github.ok, true);
  fail = true;
  advance(61000);
  const second = await tracker.getSnapshot();
  assert.equal(second.apps[0].github.ok, false);
});

test('github client sends no token when none is set and never mutates', async () => {
  const seen = [];
  const client = R.createGithubClient({ token: null, fetchImpl: async (url, init) => { seen.push({ url, init }); return { ok: true, json: async () => [] }; } });
  assert.equal(client.hasToken, false);
  await client.get('/repos/a/b/commits');
  assert.equal(seen[0].init.headers.Authorization, undefined);
  assert.ok(!seen[0].init.method || seen[0].init.method === 'GET');
  const withToken = R.createGithubClient({ token: 'tok', fetchImpl: async (u, init) => { seen.push({ init }); return { ok: true, json: async () => [] }; } });
  await withToken.get('/x');
  assert.equal(seen[1].init.headers.Authorization, 'Bearer tok');
  assert.equal(R.githubTokenFromEnv({}), null);
  assert.equal(R.githubTokenFromEnv({ GH_TOKEN: ' t ' }), 't');
});

function appWith(tracker) {
  const app = express();
  app.set('view engine', 'ejs');
  app.set('views', path.join(__dirname, '..', 'views'));
  // Stub the shared chrome so the test renders the page body only.
  const stub = { '/partials/document-head': '', '/partials/app-header': '', '/partials/sidebar': '', '/partials/chrome-end': '' };
  const orig = ejs.fileLoader;
  ejs.fileLoader = (file, ...rest) => {
    for (const k of Object.keys(stub)) if (String(file).endsWith(k + '.ejs')) return stub[k];
    return orig(file, ...rest);
  };
  R.registerReleasesRoutes(app, { tracker, logger: { warn() {} } });
  return app;
}

async function withServer(app, fn) {
  const server = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  try { return await fn(`http://127.0.0.1:${server.address().port}`); } finally { server.close(); }
}

test('GET /api/releases returns ok plus the snapshot, uncached by browsers', async () => {
  const { tracker } = trackerWith();
  await withServer(appWith(tracker), async (base) => {
    const res = await fetch(base + '/api/releases');
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.apps[0].services.length, 2);
    const text = JSON.stringify(body);
    assert.ok(!/ghp_|Bearer|github_pat_/.test(text));
  });
});

test('GET /api/releases is 503 when the registry failed to load', async () => {
  await withServer(appWith(null), async (base) => {
    const res = await fetch(base + '/api/releases');
    assert.equal(res.status, 503);
  });
});

test('GET /releases renders services, unavailable notes and no dashes in copy', async () => {
  const gcloud = async () => { const e = new Error('x'); e.code = 'ENOENT'; throw e; };
  const { tracker } = trackerWith({ gcloud, github: fakeGithub({ hasToken: false }) });
  await withServer(appWith(tracker), async (base) => {
    const res = await fetch(base + '/releases');
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.ok(html.includes('Demo'));
    assert.ok(html.includes('unavailable (no read credential)'));
    assert.ok(html.includes('api-acme-prod-00129-sft'));
    assert.ok(!/[\u2013\u2014]/.test(html));
  });
});

test('GET /releases renders live data when everything is readable', async () => {
  const { tracker } = trackerWith();
  await withServer(appWith(tracker), async (base) => {
    const html = await (await fetch(base + '/releases')).text();
    assert.ok(html.includes('v300'));
    assert.ok(html.includes('run 11'));
    assert.ok(html.includes('web-acme-prod-00003-ccc'));
    assert.ok(html.includes('web-acme-prod-00002-bbb'));
    assert.ok(html.includes('fix: one'));
    assert.ok(!/[\u2013\u2014]/.test(html));
  });
});

test('the page and the API sit behind the login gate', () => {
  const { createAuth } = require('../lib/auth');
  const auth = createAuth({ brainStore: null, mcpApiKey: 'k', bcrypt: require('bcrypt') });
  for (const url of ['/releases', '/api/releases']) {
    let status = null; let location = null;
    const res = { set() {}, redirect(c, l) { status = c; location = l; }, status(c) { status = c; return this; }, json() {} };
    let passed = false;
    auth.gate({ method: 'GET', path: url, originalUrl: url, headers: { accept: 'text/html' }, query: {} }, res, () => { passed = true; });
    assert.equal(passed, false, url + ' must not pass without a session or key');
    assert.ok([302, 401].includes(status));
  }
});
