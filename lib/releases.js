'use strict';

/**
 * Release tracker: read-only view of what is shipping for registered apps.
 *
 * For each registered app (config/releases.json) it reads, per refresh:
 *   - the latest commits on the deploy branch, the latest release tag and its
 *     commit, and the latest successful deploy workflow run, from GitHub;
 *   - for every Cloud Run service, the live revision with its traffic share and
 *     the rollback revision (the previous ready revision), through the gcloud
 *     CLI when the host has it and can read the project;
 *   - an optional public probe URL, used only when the Cloud Run read is not
 *     available.
 *
 * It never writes anywhere and never creates credentials. A GitHub token is
 * taken from OVERCLAW_GITHUB_TOKEN (or GITHUB_TOKEN / GH_TOKEN) when the host
 * has one. Anything that cannot be read is reported as unavailable, with the
 * reason, instead of failing the page. Tokens and raw error text are never
 * included in the output.
 */

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

const DEFAULT_CONFIG_PATH = path.join(__dirname, '..', 'config', 'releases.json');
const NO_CREDENTIAL = 'unavailable (no read credential)';

const ID_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const REPO_RE = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
const BRANCH_RE = /^[A-Za-z0-9][A-Za-z0-9._\/-]{0,99}$/;
const WORKFLOW_RE = /^[A-Za-z0-9_.-]{1,100}\.ya?ml$/;
const GCP_NAME_RE = /^[a-z][a-z0-9-]{0,62}$/;
const PATH_RE = /^[A-Za-z0-9_]+(\.[A-Za-z0-9_]+)*$/;

class RegistryError extends Error {}

function fail(msg) { throw new RegistryError(msg); }

function str(v, label, re) {
  if (typeof v !== 'string' || !re.test(v)) fail(`invalid ${label}`);
  return v;
}

function clampInt(v, min, max, dflt) {
  const n = Number.parseInt(v, 10);
  if (!Number.isFinite(n)) return dflt;
  return Math.min(Math.max(n, min), max);
}

function parseProbe(raw, label) {
  if (raw == null) return null;
  if (typeof raw !== 'object') fail(`invalid ${label}`);
  let url;
  try { url = new URL(raw.url); } catch { fail(`invalid ${label}.url`); }
  if (url.protocol !== 'https:' || url.username || url.password) fail(`${label}.url must be plain https`);
  const out = { url: url.toString(), revisionPath: null, versionPath: null };
  for (const k of ['revisionPath', 'versionPath']) {
    if (raw[k] != null) out[k] = str(raw[k], `${label}.${k}`, PATH_RE);
  }
  if (!out.revisionPath && !out.versionPath) fail(`${label} needs revisionPath or versionPath`);
  return out;
}

/** Validate and normalise registry JSON. Throws RegistryError on bad input. */
function parseRegistry(raw) {
  const doc = typeof raw === 'string' ? safeJson(raw) : raw;
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) fail('registry must be an object');
  if (doc.version !== 1) fail('unsupported registry version');
  if (!Array.isArray(doc.apps)) fail('apps must be a list');
  const seen = new Set();
  const apps = doc.apps.map((a, i) => {
    const label = `apps[${i}]`;
    if (!a || typeof a !== 'object') fail(`invalid ${label}`);
    const id = str(a.id, `${label}.id`, ID_RE);
    if (seen.has(id)) fail(`duplicate app id ${id}`);
    seen.add(id);
    const services = Array.isArray(a.services) ? a.services : [];
    const sSeen = new Set();
    return {
      id,
      name: typeof a.name === 'string' && a.name ? a.name.slice(0, 80) : id,
      repo: str(a.repo, `${label}.repo`, REPO_RE),
      private: a.private === true,
      deployBranch: str(a.deployBranch || 'main', `${label}.deployBranch`, BRANCH_RE),
      deployWorkflow: str(a.deployWorkflow || 'deploy.yml', `${label}.deployWorkflow`, WORKFLOW_RE),
      releaseTagPattern: parsePattern(a.releaseTagPattern, `${label}.releaseTagPattern`),
      services: services.map((s, j) => {
        const sl = `${label}.services[${j}]`;
        if (!s || typeof s !== 'object') fail(`invalid ${sl}`);
        const sid = str(s.id, `${sl}.id`, ID_RE);
        if (sSeen.has(sid)) fail(`duplicate service id ${sid} in ${id}`);
        sSeen.add(sid);
        let cloudRun = null;
        if (s.cloudRun != null) {
          const c = s.cloudRun;
          if (!c || typeof c !== 'object') fail(`invalid ${sl}.cloudRun`);
          cloudRun = {
            project: str(c.project, `${sl}.cloudRun.project`, GCP_NAME_RE),
            region: str(c.region, `${sl}.cloudRun.region`, GCP_NAME_RE),
            service: str(c.service, `${sl}.cloudRun.service`, GCP_NAME_RE),
          };
        }
        return {
          id: sid,
          name: typeof s.name === 'string' && s.name ? s.name.slice(0, 80) : sid,
          role: typeof s.role === 'string' ? s.role.slice(0, 80) : '',
          cloudRun,
          probe: parseProbe(s.probe, `${sl}.probe`),
        };
      }),
    };
  });
  return {
    refreshSeconds: clampInt(doc.refreshSeconds, 30, 3600, 90),
    commitLimit: clampInt(doc.commitLimit, 1, 20, 5),
    apps,
  };
}

function parsePattern(v, label) {
  if (v == null) return null;
  if (typeof v !== 'string' || v.length > 100) fail(`invalid ${label}`);
  try { new RegExp(v); } catch { fail(`invalid ${label}`); }
  return v;
}

function safeJson(text) {
  try { return JSON.parse(text); } catch { fail('registry is not valid JSON'); }
  return null;
}

function loadRegistry(file = process.env.OVERCLAW_RELEASES_CONFIG || DEFAULT_CONFIG_PATH) {
  return parseRegistry(fs.readFileSync(file, 'utf8'));
}

// ---------------------------------------------------------------------------
// GitHub (read only)
// ---------------------------------------------------------------------------

function githubTokenFromEnv(env = process.env) {
  return String(env.OVERCLAW_GITHUB_TOKEN || env.GITHUB_TOKEN || env.GH_TOKEN || '').trim() || null;
}

/** Minimal GET-only GitHub REST client. Returns parsed JSON or throws {status}. */
function createGithubClient({ token = githubTokenFromEnv(), fetchImpl = globalThis.fetch, timeoutMs = 10000 } = {}) {
  async function get(apiPath) {
    const headers = { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'overclaw-releases' };
    if (token) headers.Authorization = 'Bearer ' + token;
    const res = await fetchImpl('https://api.github.com' + apiPath, { headers, signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) { const e = new Error('github ' + res.status); e.status = res.status; throw e; }
    return res.json();
  }
  return { get, hasToken: !!token };
}

function shortSha(sha) { return String(sha || '').slice(0, 7); }

function firstLine(s) { return String(s || '').split('\n')[0].slice(0, 200); }

function failureReason(err, hasToken) {
  const status = err && err.status;
  if (status === 401 || status === 403 || status === 404) return hasToken ? 'unavailable (token cannot read this repo)' : NO_CREDENTIAL;
  if (status === 429) return 'unavailable (GitHub rate limit)';
  return 'unavailable (GitHub request failed)';
}

async function fetchGithubApp(app, { github, commitLimit }) {
  const base = `/repos/${app.repo}`;
  const out = { ok: true, commits: [], release: null, deploy: null, previousDeploy: null, errors: [] };
  if (app.private && !github.hasToken) {
    return { ok: false, commits: [], release: null, deploy: null, previousDeploy: null, errors: [NO_CREDENTIAL] };
  }
  const settle = async (label, fn) => {
    try { return await fn(); } catch (err) { out.errors.push(`${label}: ${failureReason(err, github.hasToken)}`); return null; }
  };
  const branch = encodeURIComponent(app.deployBranch);
  const [commits, releases, tags, runs] = await Promise.all([
    settle('commits', () => github.get(`${base}/commits?sha=${branch}&per_page=${commitLimit}`)),
    settle('release', () => github.get(`${base}/releases?per_page=10`)),
    settle('tags', () => github.get(`${base}/tags?per_page=30`)),
    settle('deploy', () => github.get(`${base}/actions/workflows/${app.deployWorkflow}/runs?branch=${branch}&status=success&per_page=2`)),
  ]);
  if (Array.isArray(commits)) {
    out.commits = commits.map(c => ({
      sha: c.sha,
      short: shortSha(c.sha),
      message: firstLine(c.commit && c.commit.message),
      author: (c.commit && c.commit.author && c.commit.author.name) || (c.author && c.author.login) || 'unknown',
      date: (c.commit && c.commit.author && c.commit.author.date) || null,
      url: c.html_url || null,
    }));
  }
  const re = app.releaseTagPattern ? new RegExp(app.releaseTagPattern) : null;
  if (Array.isArray(releases)) {
    const rel = releases.find(r => !r.draft && (!re || re.test(r.tag_name)));
    if (rel) {
      const tag = Array.isArray(tags) ? tags.find(t => t.name === rel.tag_name) : null;
      out.release = {
        tag: rel.tag_name,
        name: rel.name || rel.tag_name,
        sha: tag ? tag.commit.sha : (/^[0-9a-f]{40}$/.test(rel.target_commitish || '') ? rel.target_commitish : null),
        short: shortSha(tag ? tag.commit.sha : rel.target_commitish),
        publishedAt: rel.published_at || rel.created_at || null,
        url: rel.html_url || null,
        prerelease: !!rel.prerelease,
      };
    }
  } else if (Array.isArray(tags)) {
    const t = tags.find(x => !re || re.test(x.name));
    if (t) out.release = { tag: t.name, name: t.name, sha: t.commit.sha, short: shortSha(t.commit.sha), publishedAt: null, url: null, prerelease: false };
  }
  if (runs && Array.isArray(runs.workflow_runs)) {
    const mapRun = r => ({
      id: r.id,
      url: r.html_url,
      sha: r.head_sha,
      short: shortSha(r.head_sha),
      conclusion: r.conclusion,
      event: r.event,
      time: r.updated_at || r.run_started_at || r.created_at || null,
    });
    const ok = runs.workflow_runs.filter(r => r.conclusion === 'success');
    if (ok[0]) out.deploy = mapRun(ok[0]);
    if (ok[1]) out.previousDeploy = mapRun(ok[1]);
  }
  out.ok = out.errors.length === 0;
  return out;
}

// ---------------------------------------------------------------------------
// Cloud Run (read only, gcloud CLI) and the optional public probe
// ---------------------------------------------------------------------------

function runGcloud(args, { bin = process.env.OVERCLAW_GCLOUD_BIN || 'gcloud', timeoutMs = 25000 } = {}) {
  return new Promise((resolve, reject) => {
    execFile(bin, args, {
      timeout: timeoutMs,
      maxBuffer: 4 * 1024 * 1024,
      env: { PATH: process.env.PATH, HOME: process.env.HOME, CLOUDSDK_CORE_DISABLE_PROMPTS: '1' },
    }, (err, stdout) => {
      if (err) {
        const e = new Error('gcloud failed');
        e.code = err.code;
        return reject(e);
      }
      try { resolve(JSON.parse(stdout)); } catch { reject(new Error('gcloud returned invalid JSON')); }
    });
  });
}

function revisionImage(rev) {
  const c = rev && rev.spec && Array.isArray(rev.spec.containers) ? rev.spec.containers[0] : null;
  return c && c.image ? String(c.image) : null;
}

function shortImage(image) {
  if (!image) return null;
  const digest = image.match(/@sha256:([0-9a-f]{12})/);
  const name = image.split('@')[0].split('/').pop();
  return digest ? `${name}@sha256:${digest[1]}` : name;
}

function revisionReady(rev) {
  const conds = rev && rev.status && Array.isArray(rev.status.conditions) ? rev.status.conditions : [];
  const c = conds.find(x => x.type === 'Ready');
  return !!c && String(c.status) === 'True';
}

function revisionCommit(rev) {
  const meta = (rev && rev.metadata) || {};
  const v = (meta.labels && (meta.labels['commit-sha'] || meta.labels['git-sha'])) || (meta.annotations && meta.annotations['run.googleapis.com/commit-sha']);
  return /^[0-9a-f]{7,40}$/.test(String(v || '')) ? String(v) : null;
}

/**
 * Pure: pick the serving revision and the rollback revision out of a Cloud Run
 * service description and its revision list (gcloud JSON).
 */
function pickRevisions(service, revisions) {
  const traffic = (service && service.status && Array.isArray(service.status.traffic)) ? service.status.traffic : [];
  const serving = traffic.filter(t => (t.percent || 0) > 0 && t.revisionName)
    .sort((a, b) => b.percent - a.percent)[0] || null;
  const list = Array.isArray(revisions) ? revisions.slice() : [];
  const created = r => Date.parse((r.metadata && r.metadata.creationTimestamp) || '') || 0;
  list.sort((a, b) => created(b) - created(a));
  const name = r => r.metadata && r.metadata.name;
  const servingName = serving ? serving.revisionName
    : (service && service.status && service.status.latestReadyRevisionName) || null;
  const byName = Object.fromEntries(list.map(r => [name(r), r]));
  const liveRev = servingName ? byName[servingName] : null;
  const tagged = traffic.find(t => t.tag === 'rollback' && t.revisionName && t.revisionName !== servingName);
  let rollbackName = tagged ? tagged.revisionName : null;
  let rollbackFrom = tagged ? 'rollback tag' : null;
  if (!rollbackName && servingName) {
    const liveAt = liveRev ? created(liveRev) : Infinity;
    const prev = list.find(r => name(r) !== servingName && revisionReady(r) && created(r) < liveAt);
    if (prev) { rollbackName = name(prev); rollbackFrom = 'previous ready revision'; }
  }
  const rb = rollbackName ? byName[rollbackName] : null;
  return {
    live: servingName ? {
      revision: servingName,
      image: shortImage(revisionImage(liveRev)),
      sha: liveRev ? revisionCommit(liveRev) : null,
      trafficPercent: serving ? serving.percent : null,
      createdAt: liveRev && liveRev.metadata ? liveRev.metadata.creationTimestamp || null : null,
    } : null,
    rollback: rollbackName ? {
      revision: rollbackName,
      image: shortImage(revisionImage(rb)),
      sha: rb ? revisionCommit(rb) : null,
      createdAt: rb && rb.metadata ? rb.metadata.creationTimestamp || null : null,
      from: rollbackFrom,
    } : null,
  };
}

async function fetchCloudRun(cr, gcloud) {
  const common = ['--region', cr.region, '--project', cr.project, '--format=json', '--quiet'];
  const [service, revisions] = await Promise.all([
    gcloud(['run', 'services', 'describe', cr.service, ...common]),
    gcloud(['run', 'revisions', 'list', '--service', cr.service, '--limit=15', ...common]),
  ]);
  return pickRevisions(service, revisions);
}

function dig(obj, dotted) {
  return dotted.split('.').reduce((o, k) => (o && typeof o === 'object' ? o[k] : undefined), obj);
}

async function fetchProbe(probe, fetchImpl) {
  const res = await fetchImpl(probe.url, { headers: { Accept: 'application/json', 'User-Agent': 'overclaw-releases' }, signal: AbortSignal.timeout(8000), redirect: 'error' });
  if (!res.ok) throw new Error('probe ' + res.status);
  const body = await res.json();
  const rev = probe.revisionPath ? dig(body, probe.revisionPath) : null;
  const ver = probe.versionPath ? dig(body, probe.versionPath) : null;
  return {
    revision: typeof rev === 'string' ? rev.slice(0, 120) : null,
    version: typeof ver === 'string' || typeof ver === 'number' ? String(ver).slice(0, 40) : null,
  };
}

async function fetchService(svc, { gcloud, fetchImpl }) {
  const out = {
    id: svc.id,
    name: svc.name,
    role: svc.role,
    cloudRun: svc.cloudRun ? { ...svc.cloudRun } : null,
    live: null,
    rollback: null,
    probe: null,
    revisionStatus: 'unavailable',
    revisionNote: NO_CREDENTIAL,
  };
  if (svc.cloudRun) {
    try {
      const r = await fetchCloudRun(svc.cloudRun, gcloud);
      if (r.live) {
        out.live = r.live;
        out.rollback = r.rollback;
        out.revisionStatus = 'ok';
        out.revisionNote = null;
      } else {
        out.revisionNote = 'unavailable (no serving revision found)';
      }
    } catch (err) {
      out.revisionNote = err && err.code === 'ENOENT' ? NO_CREDENTIAL + ', gcloud is not installed on this host' : NO_CREDENTIAL;
    }
  } else {
    out.revisionNote = 'not a Cloud Run service';
  }
  if (out.revisionStatus !== 'ok' && svc.probe) {
    try {
      out.probe = { ...(await fetchProbe(svc.probe, fetchImpl)), source: 'public probe' };
    } catch { /* probe is best effort */ }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Tracker: builds the snapshot, cached for refreshSeconds
// ---------------------------------------------------------------------------

function createReleaseTracker({
  registry,
  github = createGithubClient(),
  gcloud = runGcloud,
  fetchImpl = globalThis.fetch,
  now = () => Date.now(),
  logger = console,
} = {}) {
  let cache = null;
  let inflight = null;
  const ttlMs = registry.refreshSeconds * 1000;

  async function build() {
    const apps = await Promise.all(registry.apps.map(async (app) => {
      const [gh, services] = await Promise.all([
        fetchGithubApp(app, { github, commitLimit: registry.commitLimit }),
        Promise.all(app.services.map(s => fetchService(s, { gcloud, fetchImpl }))),
      ]);
      return {
        id: app.id,
        name: app.name,
        repo: app.repo,
        repoUrl: `https://github.com/${app.repo}`,
        deployBranch: app.deployBranch,
        deployWorkflow: app.deployWorkflow,
        github: {
          ok: gh.ok,
          errors: gh.errors,
          commits: gh.commits,
          release: gh.release,
          deploy: gh.deploy,
          previousDeploy: gh.previousDeploy,
        },
        services: services.map(s => ({
          ...s,
          rollbackFallback: !s.rollback && gh.previousDeploy ? { source: 'previous successful deploy run', sha: gh.previousDeploy.sha, short: gh.previousDeploy.short, url: gh.previousDeploy.url } : null,
        })),
      };
    }));
    return { generatedAt: new Date(now()).toISOString(), refreshSeconds: registry.refreshSeconds, apps };
  }

  async function getSnapshot() {
    if (cache && now() - cache.at < ttlMs) return { ...cache.data, cached: true };
    if (!inflight) {
      inflight = build().then((data) => {
        cache = { at: now(), data };
        return data;
      }).catch((err) => {
        logger.warn('releases: refresh failed: ' + (err && err.message ? err.message : 'error'));
        if (cache) return { ...cache.data, stale: true };
        throw err;
      }).finally(() => { inflight = null; });
    }
    const data = await inflight;
    return data.stale ? data : { ...data, cached: false };
  }

  return { getSnapshot, registry };
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

/**
 * GET /api/releases and the /releases page. Both sit behind the global login
 * gate (session or agent key), like every other dashboard route.
 */
function registerReleasesRoutes(app, { tracker, logger = console } = {}) {
  const unavailable = (res) => res.status(503).json({ ok: false, error: 'release registry unavailable' });
  app.get('/api/releases', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (!tracker) return unavailable(res);
    try { res.json({ ok: true, ...(await tracker.getSnapshot()) }); }
    catch (err) { logger.warn('releases: ' + err.message); res.status(502).json({ ok: false, error: 'release data unavailable' }); }
  });
  app.get('/releases', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    let snapshot = null;
    let error = null;
    if (!tracker) error = 'The release registry could not be loaded.';
    else {
      try { snapshot = await tracker.getSnapshot(); }
      catch (err) { logger.warn('releases: ' + err.message); error = 'Release data could not be refreshed.'; }
    }
    res.render('releases', { title: 'OverClaw Releases', currentPath: '/releases', snapshot, error, fmtTime });
  });
}

function fmtTime(iso) {
  const t = Date.parse(iso || '');
  if (!Number.isFinite(t)) return { utc: 'unknown', local: '' };
  const d = new Date(t);
  const local = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York', year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short',
  }).format(d);
  return { utc: d.toISOString().replace('.000Z', 'Z'), local };
}

module.exports = {
  NO_CREDENTIAL,
  RegistryError,
  parseRegistry,
  loadRegistry,
  githubTokenFromEnv,
  createGithubClient,
  fetchGithubApp,
  pickRevisions,
  fetchService,
  createReleaseTracker,
  registerReleasesRoutes,
  fmtTime,
  runGcloud,
};
