const express = require('express');

// Public demo mode (DEMO_MODE=true): sample data only, read-only, see lib/demoMode.js.
// Runs before anything else loads so no real config, database or token is picked up.
const demo = process.env.DEMO_MODE === 'true' ? require('./lib/demoMode') : null;
if (demo) demo.prepareEnv();

const path = require('path');
const { exec, execFileSync } = require('child_process');
const os = require('os');
const fs = require('fs').promises; // For async file operations
const crypto = require('crypto');
const ClawBridge = require('./lib/ClawBridge'); // Import ClawBridge
const swarmFeed = require('./lib/feed');
const { buildHeartbeatHistory, deriveHeartbeatKeys } = require('./lib/agents');
const cadenceLib = require('./lib/cadence');
const routineHealthLib = require('./lib/routineHealth');
const alertPolicyLib = require('./lib/alertPolicy');
const { createAuth, seedViewerFromEnv, isWriteMethod, canWrite, denyWrite } = require('./lib/auth');
const ASSET_V = String(Date.now());
const VaultReader = require('./lib/VaultReader'); // Vault integration
const McpServer  = require('./lib/McpServer');   // MCP protocol server
const BrainStore = require('./lib/BrainStore');  // Document DB
const instanceConfig = require('./lib/instanceConfig');
const { ThemeStore, resolveRequestTheme } = require('./lib/themePacks');
const registerThemeRoutes = require('./lib/themeRoutes');
const AgentWebhooks = require('./lib/agentWebhooks');
const { LineageStore } = require('./lib/lineage');
const registerLineageRoutes = require('./lib/lineageRoutes');
const { SecurityStore, loadCatalog } = require('./lib/security');
const registerSecurityRoutes = require('./lib/securityRoutes');
const releases = require('./lib/releases');
const spend = require('./lib/spend');
const archive = require('./lib/archive');
const agentWebhooks = new AgentWebhooks();

const app = express();

// Load OverClaw instance config at startup (sync — file is small and gitignored)
let ocConfig = {};
try {
  ocConfig = JSON.parse(require('fs').readFileSync(path.join(__dirname, 'config', 'overclaw.json'), 'utf-8'));
} catch {}

const port = parseInt(process.env.PORT || ocConfig.port || '8355', 10); // Default 8355

// OverClaw's own state (learnings, etc.) lives here, not in ~/.openclaw
// Tests point this at a temp dir so they never touch the live settings file.
const OVERCLAW_DATA_DIR = process.env.OVERCLAW_DATA_DIR
  ? path.resolve(process.env.OVERCLAW_DATA_DIR)
  : path.join(__dirname, 'data');

// Initialize ClawBridge with environment variables
const openclawGatewayUrl = process.env.OPENCLAW_GATEWAY_URL || ocConfig.openclawGatewayUrl || 'ws://127.0.0.1:18789';
const openclawApiToken = process.env.OPENCLAW_API_TOKEN;

if (!openclawApiToken) {
  console.warn('OPENCLAW_API_TOKEN is not set. ClawBridge will not be able to authenticate with OpenClaw Gateway.');
}

let clawBridge = null;
try {
  if (openclawGatewayUrl && openclawApiToken) {
    clawBridge = new ClawBridge(openclawGatewayUrl, openclawApiToken);
  } else {
    console.warn('ClawBridge disabled: OPENCLAW_GATEWAY_URL or OPENCLAW_API_TOKEN not set.');
  }
} catch (err) {
  console.warn(`ClawBridge init failed: ${err.message} — gateway routes will return degraded responses`);
}

// ---------------------------------------------------------------------------
// BrainStore — centralized document DB (replaces Git/vault-sync)
// ---------------------------------------------------------------------------
const BRAIN_DB_PATH = process.env.BRAIN_DB_PATH
  || path.join(__dirname, 'data', 'brain.db');
let brainStore;
try {
  brainStore = new BrainStore(BRAIN_DB_PATH);
  console.log(`BrainStore initialized: ${BRAIN_DB_PATH} (${brainStore.stats().documents} docs)`);
} catch (err) {
  console.warn(`BrainStore init failed: ${err.message}`);
  brainStore = null;
}

// ---------------------------------------------------------------------------
// VaultReader — coordination reads/writes. brain.db is primary; the on-disk
// vault is only used when the database cannot be opened. Git pull is disabled.
// ---------------------------------------------------------------------------
const VAULT_PATH = process.env.VAULT_PATH
  || (ocConfig.brainPath && ocConfig.brainPath.replace(/^~/, process.env.HOME))
  || path.join(process.env.HOME, 'my-vault');
let vaultReader;
try {
  vaultReader = new VaultReader(VAULT_PATH, { brainStore });
  console.log(`VaultReader initialized (source: ${brainStore ? 'brain' : 'filesystem'}) vault fallback: ${VAULT_PATH}`);
} catch (err) {
  console.warn(`VaultReader init failed: ${err.message} — vault routes will return degraded responses`);
  vaultReader = null;
}

// Seed admin user from env if that username does not exist yet.
// Viewer seed takes a bcrypt hash only, never a password.
if (brainStore) {
  const bcrypt = require('bcrypt');
  const adminUser = process.env.OVERCLAW_ADMIN_USER;
  const adminPass = process.env.OVERCLAW_ADMIN_PASS;
  if (adminUser && adminPass) {
    const existing = brainStore.getUserByUsername(adminUser);
    if (!existing) {
      bcrypt.hash(adminPass, 10).then(hash => {
        brainStore.createUser({
          id: 'admin-' + crypto.randomBytes(4).toString('hex'),
          username: adminUser,
          passwordHash: hash,
          role: 'admin'
        });
        console.log(`BrainStore: seeded admin user '${adminUser}'`);
      }).catch(() => {});
    }
  }
  const viewerSeed = seedViewerFromEnv(brainStore);
  if (viewerSeed.reason === 'created') {
    console.log('BrainStore: seeded viewer user');
  } else if (viewerSeed.reason === 'bad-hash' || viewerSeed.reason === 'bad-username' || viewerSeed.reason === 'hash-file' || viewerSeed.reason === 'store') {
    console.warn('BrainStore: viewer was not seeded (' + viewerSeed.reason + ')');
  }
}

let themeStore;
try {
  themeStore = new ThemeStore({
    builtinDir: path.join(__dirname, 'themes'),
    userDir: path.join(OVERCLAW_DATA_DIR, 'themes'),
    settingsPath: path.join(OVERCLAW_DATA_DIR, 'ui-settings.json'),
    brainStore
  });
} catch (err) {
  console.warn('Theme store init failed: ' + err.message);
  themeStore = new ThemeStore({
    builtinDir: path.join(__dirname, 'themes'),
    userDir: path.join(OVERCLAW_DATA_DIR, 'themes'),
    settingsPath: path.join(OVERCLAW_DATA_DIR, 'ui-settings.json'),
    brainStore: null
  });
}

// Set EJS as the templating engine
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));

// Serve static files from the 'public' directory
app.use(express.static(path.join(__dirname, 'public')));
app.use(express.json({ limit: '256kb' }));
app.use(express.urlencoded({ extended: false, limit: '16kb' }));
if (demo) demo.attach(app, { brainStore });
// Tailscale Serve and other local proxies terminate HTTPS on loopback.
app.set('trust proxy', 'loopback');

app.use((req, res, next) => {
  try {
    if (!themeStore) throw new Error('theme store unavailable');
    const resolved = resolveRequestTheme(themeStore, req.query && req.query.theme);
    const pack = resolved.pack;
    res.locals.themeId = pack.id;
    res.locals.themeCss = pack.css;
    res.locals.themeColor = pack.themeColor;
    res.locals.themeFontStylesheet = (pack.fonts && pack.fonts.stylesheet) || '';
    res.locals.themeEffects = pack.effects || [];
    res.locals.themeName = pack.name;
    res.locals.themeDefaultId = resolved.defaultId;
    res.locals.themePreview = resolved.preview;
  } catch (err) {
    res.locals.themeId = 'matrix';
    res.locals.themeCss = '';
    res.locals.themeColor = '#000000';
    res.locals.themeFontStylesheet = '';
    res.locals.themeEffects = ['digital-rain'];
    res.locals.themeName = 'Matrix';
    res.locals.themeDefaultId = 'matrix';
    res.locals.themePreview = false;
  }
  next();
});


// ---------------------------------------------------------------------------
// Login gate: every page and dashboard API needs a session. Agent routes keep
// their existing bearer-key auth. Fails closed until a user exists.
// See lib/auth.js for the exact route lists and README "Login".
// ---------------------------------------------------------------------------
const auth = createAuth({
  brainStore,
  mcpApiKey: process.env.MCP_API_KEY || ocConfig.mcpApiKey || null,
  bcrypt: require('bcrypt'),
});
app.get('/healthz', (req, res) => { res.set('Cache-Control', 'no-store'); res.json({ ok: true }); });
app.use(auth.gate);
// Per-IP cap for dashboard routes that read files, shell out, or write the vault.
// Callers that passed the agent key are skipped so agent traffic is never throttled.
const dashboardRateLimit = require('express-rate-limit').rateLimit({
  windowMs: 60 * 1000,
  limit: 120,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  skip: (req) => req.authVia === 'bearer',
});
app.get('/login', auth.loginPage);
app.get('/logout', auth.logout);
app.post('/logout', auth.logout);

// ---------------------------------------------------------------------------
// Build / version info — captured once at process start.
// No env vars, no filesystem paths (repo folder name only), no secrets.
// ---------------------------------------------------------------------------
function gitOut(args) {
  try {
    const out = execFileSync('git', args, {
      cwd: __dirname,
      encoding: 'utf8',
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'ignore']
    });
    const trimmed = String(out).trim();
    return trimmed || 'unknown';
  } catch {
    return 'unknown';
  }
}

function readPackageMeta() {
  try {
    const pkg = JSON.parse(require('fs').readFileSync(path.join(__dirname, 'package.json'), 'utf8'));
    return {
      name: pkg.name || 'overclaw',
      version: pkg.version || 'unknown'
    };
  } catch {
    return { name: 'overclaw', version: 'unknown' };
  }
}

function formatInZones(value) {
  const d = value instanceof Date ? value : new Date(value);
  if (!value || value === 'unknown' || isNaN(d.getTime())) {
    return { utc: 'unknown', americaNewYork: 'unknown' };
  }
  let americaNewYork = 'unknown';
  try {
    const parts = Object.fromEntries(
      new Intl.DateTimeFormat('en-US', {
        timeZone: 'America/New_York',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hour12: false,
        timeZoneName: 'short'
      }).formatToParts(d).filter((p) => p.type !== 'literal').map((p) => [p.type, p.value])
    );
    const hour = parts.hour === '24' ? '00' : parts.hour;
    americaNewYork = `${parts.year}-${parts.month}-${parts.day}T${hour}:${parts.minute}:${parts.second} ${parts.timeZoneName}`;
  } catch {
    americaNewYork = 'unknown';
  }
  return { utc: d.toISOString(), americaNewYork };
}

function formatUptime(seconds) {
  const s = Math.max(0, Math.floor(Number(seconds) || 0));
  const days = Math.floor(s / 86400);
  const hours = Math.floor((s % 86400) / 3600);
  const mins = Math.floor((s % 3600) / 60);
  const secs = s % 60;
  const parts = [];
  if (days) parts.push(days + 'd');
  if (hours || days) parts.push(hours + 'h');
  if (mins || hours || days) parts.push(mins + 'm');
  parts.push(secs + 's');
  return parts.join(' ');
}

const pkgMeta = readPackageMeta();
const STARTED_AT = new Date();
const BUILD_INFO = {
  name: pkgMeta.name,
  version: pkgMeta.version,
  repo: path.basename(__dirname),
  commit: gitOut(['rev-parse', 'HEAD']),
  commitShort: gitOut(['rev-parse', '--short', 'HEAD']),
  commitDate: gitOut(['log', '-1', '--format=%cI']),
  commitSubject: gitOut(['log', '-1', '--format=%s']),
  branch: gitOut(['rev-parse', '--abbrev-ref', 'HEAD'])
};

function getVersionPayload() {
  const commitTimes = formatInZones(BUILD_INFO.commitDate);
  const started = formatInZones(STARTED_AT);
  const uptimeSeconds = Math.floor(process.uptime());
  return {
    name: BUILD_INFO.name,
    version: BUILD_INFO.version,
    repo: BUILD_INFO.repo,
    git: {
      commit: BUILD_INFO.commit,
      commitShort: BUILD_INFO.commitShort,
      commitDateUtc: commitTimes.utc,
      commitDateAmericaNewYork: commitTimes.americaNewYork,
      commitSubject: BUILD_INFO.commitSubject,
      branch: BUILD_INFO.branch
    },
    deployed: {
      startedAtUtc: started.utc,
      startedAtAmericaNewYork: started.americaNewYork,
      uptimeSeconds,
      uptime: formatUptime(uptimeSeconds)
    },
    runtime: {
      node: process.version,
      hostname: os.hostname()
    }
  };
}


// Helper function to extract agent ID from session key (duplicate for server-side use)
function getAgentIdFromSessionKey(sessionKey) {
    const parts = sessionKey.split(':');
    if (parts.length > 1 && parts[0] === 'agent') {
        return parts[1];
    }
    return null;
}

// ---------------------------------------------------------------------------
// Stuck task detection helpers
// ---------------------------------------------------------------------------
const STUCK_DAYS_DEFAULT = parseInt(ocConfig.stuckDaysThreshold || '5', 10);

const { flagStuckTask: flagStuckTaskAt, flagTaskBoardStuck: flagTaskBoardStuckAt } = require('./lib/taskFlags');

/**
 * Mutates a task object with isStuck / isOverdue / isStale / staleDays / stuckReason.
 * Dates are judged in America/New_York (see lib/taskFlags.js).
 */
function flagStuckTask(task, now = Date.now(), stuckDays = STUCK_DAYS_DEFAULT) {
  return flagStuckTaskAt(task, now, stuckDays);
}
function flagTaskBoardStuck(board, now = Date.now(), stuckDays = STUCK_DAYS_DEFAULT) {
  return flagTaskBoardStuckAt(board, now, stuckDays);
}

/**
 * Parse Task Board.md and move one in-progress row to the blocked section.
 * Returns updated file content (does NOT write or commit).
 */
function moveTaskToBlocked(content, taskId, reason) {
  const today = new Date().toISOString().slice(0, 10);
  const lines  = content.split('\n');
  let sec = null, taskRowIdx = -1, taskRowCells = null, blockedSepIdx = -1;

  for (let i = 0; i < lines.length; i++) {
    const t  = lines[i].trim();
    const hm = t.match(/^##\s+(.*)/);
    if (hm) { sec = hm[1].toLowerCase(); continue; }

    // In-progress section — find the task row by ID
    if (sec && sec.includes('progress') && t.startsWith('|')) {
      if (t.includes(taskId) && !/^\|[\s\-:]+\|/.test(t)) {
        taskRowIdx   = i;
        taskRowCells = t.replace(/^\|/, '').replace(/\|$/, '').split('|').map(c => c.trim());
      }
    }
    // Blocked section — track separator row position so we can insert after it
    if (sec && sec.includes('blocked') && /^\|[\s\-:]+\|/.test(t)) {
      blockedSepIdx = i;
    }
  }

  if (taskRowIdx === -1) throw new Error(`Task ${taskId} not found in In Progress section`);

  // Build the blocked row
  // In Progress columns: TaskId | Title | Agent | Started  | Deadline
  // Blocked columns:     TaskId | Title | Agent | Blocked Since | Reason
  const idCell    = taskRowCells[0] || taskId;
  const titleCell = taskRowCells[1] || '';
  const agentCell = taskRowCells[2] || '';
  const blockedRow = `| ${idCell} | ${titleCell} | ${agentCell} | ${today} | ${reason} |`;

  // Remove from in-progress
  const newLines = lines.filter((_, i) => i !== taskRowIdx);

  // Adjust blocked separator index after the removal
  const adjSepIdx = blockedSepIdx > taskRowIdx ? blockedSepIdx - 1 : blockedSepIdx;

  if (adjSepIdx >= 0) {
    // Insert immediately after the blocked table's separator row
    newLines.splice(adjSepIdx + 1, 0, blockedRow);
  } else {
    // Blocked table has no separator (empty / absent) — bootstrap it
    let hdrIdx = -1, s2 = null;
    for (let i = 0; i < newLines.length; i++) {
      const hm = newLines[i].trim().match(/^##\s+(.*)/);
      if (hm) s2 = hm[1].toLowerCase();
      if (s2 && s2.includes('blocked') && hdrIdx === -1) hdrIdx = i;
    }
    const tableLines = [
      '',
      '| Task ID | Title | Agent | Blocked Since | Reason |',
      '|---------|-------|-------|---------------|--------|',
      blockedRow,
    ];
    if (hdrIdx >= 0) {
      newLines.splice(hdrIdx + 1, 0, ...tableLines);
    } else {
      newLines.push('', '## \ud83d\udea7 Blocked', ...tableLines);
    }
  }

  return newLines.join('\n');
}


// ---------------------------------------------------------------------------
// Task Board — assignment helpers
// ---------------------------------------------------------------------------

/** Move an Inbox row → In Progress. newAgent = vault shortname (lowercase). */
function moveTaskToInProgress(content, taskId, newAgent) {
  const today  = new Date().toISOString().slice(0, 10);
  const lines  = content.split('\n');
  let sec = null, rowIdx = -1, rowCells = null, ipSepIdx = -1;
  for (let i = 0; i < lines.length; i++) {
    const t  = lines[i].trim();
    const hm = t.match(/^##\s+(.*)/);
    if (hm) { sec = hm[1].toLowerCase(); continue; }
    if (sec && sec.includes('inbox') && t.startsWith('|') && t.includes(taskId) && !/^\|[\s\-:]+\|/.test(t)) {
      rowIdx   = i;
      rowCells = t.replace(/^\|/, '').replace(/\|$/, '').split('|').map(c => c.trim());
    }
    if (sec && sec.includes('progress') && /^\|[\s\-:]+\|/.test(t)) ipSepIdx = i;
  }
  if (rowIdx === -1) throw new Error(`Task ${taskId} not found in Inbox section`);
  // Inbox: TaskId | Title | AssignedTo | Priority | Deadline | Created
  const ipRow = `| ${rowCells[0]||taskId} | ${rowCells[1]||''} | ${newAgent} | ${today} | ${rowCells[4]||'\u2014'} |`;
  const nl    = lines.filter((_, i) => i !== rowIdx);
  const adj   = ipSepIdx > rowIdx ? ipSepIdx - 1 : ipSepIdx;
  if (adj >= 0) {
    nl.splice(adj + 1, 0, ipRow);
  } else {
    let hi = -1, s2 = null;
    for (let i = 0; i < nl.length; i++) {
      const hm = nl[i].trim().match(/^##\s+(.*)/);
      if (hm) s2 = hm[1].toLowerCase();
      if (s2 && s2.includes('progress') && hi === -1) hi = i;
    }
    const tbl = ['', '| Task ID | Title | Agent | Started | Deadline |', '|---------|-------|-------|---------|----------|', ipRow];
    if (hi >= 0) nl.splice(hi + 1, 0, ...tbl); else nl.push('', '## \ud83d\udd04 In Progress', ...tbl);
  }
  return nl.join('\n');
}

/** Update Agent cell on a Blocked row (keep status/reason). */
function updateBlockedTaskAgent(content, taskId, newAgent, sectionKey) {
  const key = sectionKey || 'blocked';
  const lines = content.split('\n');
  let sec = null;
  for (let i = 0; i < lines.length; i++) {
    const t  = lines[i].trim();
    const hm = t.match(/^##\s+(.*)/);
    if (hm) { sec = hm[1].toLowerCase(); continue; }
    if (sec && sec.includes(key) && t.startsWith('|') && t.includes(taskId) && !/^\|[\s\-:]+\|/.test(t)) {
      const cells = lines[i].replace(/^\|/, '').replace(/\|$/, '').split('|');
      if (cells.length >= 3) cells[2] = ` ${newAgent} `;
      lines[i] = '|' + cells.join('|') + '|';
      return lines.join('\n');
    }
  }
  throw new Error(`Task ${taskId} not found in ${key === 'progress' ? 'In Progress' : 'Blocked'} section`);
}

/** Move an In-Progress or Blocked row back to Inbox (unassign). */
function moveTaskToInbox(content, taskId, fromSection) {
  const today   = new Date().toISOString().slice(0, 10);
  const lines   = content.split('\n');
  let sec = null, rowIdx = -1, rowCells = null, inboxSepIdx = -1;
  const fromKey = fromSection === 'inProgress' ? 'progress' : 'blocked';

  for (let i = 0; i < lines.length; i++) {
    const t  = lines[i].trim();
    const hm = t.match(/^##\s+(.*)/);
    if (hm) { sec = hm[1].toLowerCase(); continue; }
    if (sec && sec.includes(fromKey) && t.startsWith('|') &&
        t.includes(taskId) && !/^\|[\s\-:]+\|/.test(t)) {
      rowIdx   = i;
      rowCells = t.replace(/^\|/, '').replace(/\|$/, '').split('|').map(c => c.trim());
    }
    if (sec && sec.includes('inbox') && /^\|[\s\-:]+\|/.test(t)) inboxSepIdx = i;
  }

  if (rowIdx === -1) throw new Error(`Task ${taskId} not found in ${fromSection} section`);

  // InProgress cols: TaskId | Title | Agent | Started  | Deadline
  // Blocked cols:    TaskId | Title | Agent | Blocked Since | Reason
  // Inbox cols:      TaskId | Title | Assigned To | Priority | Deadline | Created
  const idCell    = rowCells[0] || taskId;
  const titleCell = rowCells[1] || '';
  const deadline  = fromSection === 'inProgress' ? (rowCells[4] || '\u2014') : '\u2014';
  const inboxRow  = `| ${idCell} | ${titleCell} | \u2014 | \u2014 | ${deadline} | ${today} |`;

  const newLines  = lines.filter((_, i) => i !== rowIdx);
  const adjSepIdx = inboxSepIdx > rowIdx ? inboxSepIdx - 1 : inboxSepIdx;

  if (adjSepIdx >= 0) {
    newLines.splice(adjSepIdx + 1, 0, inboxRow);
  } else {
    let hdrIdx = -1, s2 = null;
    for (let i = 0; i < newLines.length; i++) {
      const hm = newLines[i].trim().match(/^##\s+(.*)/);
      if (hm) s2 = hm[1].toLowerCase();
      if (s2 && s2.includes('inbox') && hdrIdx === -1) hdrIdx = i;
    }
    const tbl = ['', '| Task ID | Title | Assigned To | Priority | Deadline | Created |',
      '|---------|-------|-------------|----------|----------|---------|', inboxRow];
    if (hdrIdx >= 0) newLines.splice(hdrIdx + 1, 0, ...tbl);
    else newLines.push('', '## \ud83d\udce5 Inbox', ...tbl);
  }

  return newLines.join('\n');
}

const TASK_BOARD_DOC = '03 - Agents/Coordination/Task Board.md';

/** Git pull / vault-sync push is disabled. Writes already persist in brain.db. */
async function vaultSync(_message) {
  return {
    ok: true,
    skipped: true,
    disabled: true,
    stdout: '',
    stderr: '',
    message: 'vault-sync disabled; writes go to brain.db',
    source: vaultReader && vaultReader._brainUsable() ? 'brain' : 'filesystem',
  };
}

async function readCoordDoc(rel) {
  if (!vaultReader) throw new Error('VaultReader not available');
  return vaultReader.getFile(rel);
}

async function writeCoordDoc(rel, content, changeNote) {
  if (!vaultReader) throw new Error('VaultReader not available');
  const written = await vaultReader._writeVaultFile(rel, content, {
    updatedBy: 'overclaw',
    changeNote: changeNote || null,
  });
  return { ok: true, via: vaultReader._brainUsable() ? 'brain' : 'filesystem', ...written };
}

/** Classify a task id from its note in brain.db (filesystem only if the DB is down). */
async function loadTaskClassification(taskId, title) {
  const { classifyTask } = require('./lib/taskClassification');
  const rel = '03 - Agents/Coordination/Tasks/' + taskId + '.md';
  let content = '';
  try { content = await readCoordDoc(rel); } catch { content = ''; }
  const fm = parseFrontmatterText(content);
  let body = content;
  if (content.startsWith('---')) {
    const end = content.indexOf('\n---', 3);
    if (end !== -1) body = content.slice(end + 4);
  }
  let heartbeats = [];
  try {
    if (vaultReader && vaultReader.heartbeatIndex) heartbeats = await vaultReader.heartbeatIndex();
  } catch { heartbeats = []; }
  return classifyTask({
    taskId,
    title: title || fm.title || '',
    frontmatter: fm,
    body,
    heartbeats,
  });
}

/** Write a Tier-2 notification .md for any agent. */
async function writeNotificationFile(agentKey, taskId, title, fromSection) {
  const agentName = agentKey.charAt(0).toUpperCase() + agentKey.slice(1);
  const now   = new Date();
  const stamp = now.toISOString().slice(0, 16).replace('T', '-').replace(':', '-');
  const rel   = '03 - Agents/Notifications/' + agentName + '/' + stamp + '-task-assigned.md';
  const body = [
    '---',
    'type: task-assigned',
    `taskId: ${taskId}`,
    `assignedAt: ${now.toISOString()}`,
    `fromSection: ${fromSection}`,
    '---', '',
    `# Task Assignment: ${taskId}`, '',
    `You have been assigned **${taskId}** from the Task Board.`, '',
    `**Title:** ${title}`,
    `**From:** ${fromSection === 'inbox' ? 'Inbox → In Progress' : 'Blocked (agent reassigned)'}`,
    `**Assigned at:** ${now.toLocaleString('en-US', { timeZone: 'America/New_York' })} ET`, '',
    'Check the Task Board for full details.', '',
  ].join('\n');
  await writeCoordDoc(rel, body, 'task assignment notification ' + taskId);
  return { agentName };
}

// Root route - Dashboard
app.get('/', (req, res) => res.redirect(301, '/swarm'));

// Agents screen route — swarm personas from vault registry
app.get('/agents', (req, res) => {
  res.render('agents', { title: 'Swarm Agents', currentPath: '/agents' });
});

// GET /api/agents/onboarding-snippet?agent=<name>
// Returns a tailored onboarding snippet for copy-paste into a new agent session.
app.get('/api/agents/onboarding-snippet', async (req, res) => {
  const agentKey = (req.query.agent || '').trim().toLowerCase();
  if (!agentKey) return res.status(400).json({ error: 'agent query param required' });

  // Pull live agent registry and config
  let agentData = {};
  const cfg = await readConfig();
  const inst = instanceConfig.readInstanceConfig();
  const net = Object.assign({ localhostIp: '127.0.0.1', localnetIp: '192.0.2.10', privateWanIp: '10.0.0.1', publicWanIp: '' }, inst.network || {}, cfg.network || {});

  try {
    const agents = await vaultReader.getAgentRegistry();
    const found  = agents.find(a =>
      (a.nickname || a.agent || '').toLowerCase() === agentKey
    );
    if (found) agentData = found;
  } catch (e) { /* best-effort */ }

  // Capitalise first letter for display
  const name    = agentKey.charAt(0).toUpperCase() + agentKey.slice(1);
  const role    = agentData.primary_role || agentData.role || 'Agent';
  const machine = agentData.machine || 'unknown';
  const type    = agentData.type    || 'AI Agent';
  const account = agentData.account || '';

  // Zone determines which IP to use for MCP endpoint
  // Priority: config agentZones → agent registry network_zone field → default 'localnet'
  const savedZones = cfg.agentZones || {};
  const zone    = savedZones[agentKey] ||
                  (agentData.network_zone || agentData.zone || '').toLowerCase().replace(/[^a-z_]/g, '') ||
                  'localnet';
  const ZONE_LABELS = {
    localhost:   'localhost (same host as OverClaw)',
    localnet:    'localnet (LAN)',
    private_wan: 'private WAN (Tailscale/VPN)',
    public_wan:  'public WAN (internet)',
  };
  const mcpHostMap = {
    localhost:   net.localhostIp  || '127.0.0.1',
    localnet:    net.localnetIp   || '192.0.2.10',
    private_wan: net.privateWanIp || '10.0.0.1',
    public_wan:  net.publicWanIp  || '<PUBLIC_WAN_IP>',
  };
  const mcpHost = mcpHostMap[zone] || mcpHostMap.localnet;
  const mcpPort = cfg.port || 8355;
  const mcpUrl  = `http://${mcpHost}:${mcpPort}/mcp`;
  const sseUrl  = `http://${mcpHost}:${mcpPort}/mcp/sse`;
  const brainUrl = `http://${mcpHost}:${mcpPort}/brain`;
  const swarmUrl = `http://${mcpHost}:${mcpPort}/swarm`;

  const snippet = [
    `# OverClaw Onboarding — ${name}`,
    ``,
    `You are **${name}**, an AI agent in ${inst.swarmName || 'your agent swarm'}`,
    `- **Role:** ${role}`,
    `- **Machine:** ${machine}`,
    `- **Type:** ${type}`,
    account ? `- **Account:** ${account}` : null,
    `- **Network Zone:** \`${zone}\` — ${ZONE_LABELS[zone] || zone}`,
    ``,
    `## 🔌 MCP Connection`,
    ``,
    `Connect to the OverClaw coordination server:`,
    ``,
    `- **Endpoint:** \`${mcpUrl}\`  (Streamable HTTP, MCP 2025-03-26)`,
    `- **SSE:** \`${sseUrl}\``,
    `- **API key:** get from Bitwarden item \`overclaw-mcp-key\``,
    `- **Auth header:** \`Authorization: Bearer <key>\``,
    `- **Agent header:** \`X-Agent-Name: ${agentKey}\` (always pass this on REST calls)`,
    `- **MCP tool calls:** pass \`_agentName: "${agentKey}"\` in every tool argument`,
    ``,
    `## 📚 First Steps After Connecting`,
    ``,
    `1. **Read the Brain README** — your canonical orientation doc:`,
    `   \`brain_read({ path: "README.md" })\``,
    `   Or browse: ${brainUrl}?path=README.md`,
    ``,
    `2. **Check notifications** — any tasks assigned to you:`,
    `   \`get_notifications({ agent: "${agentKey}" })\``,
    ``,
    `3. **Check your task inbox:**`,
    `   \`get_my_tasks({ agent: "${agentKey}" })\``,
    ``,
    `4. **Claim and work tasks:**`,
    `   \`get_task\`, \`claim_task\`, \`complete_task\`, \`block_task\``,
    ``,
    `## 🧠 Brain DB Quick Reference`,
    ``,
    `| Tool | Purpose |`,
    `|------|---------|`,
    `| \`brain_read\`   | Read a document by path |`,
    `| \`brain_write\`  | Create or update a document |`,
    `| \`brain_search\` | Full-text search across all docs |`,
    `| \`brain_list\`   | List directory contents |`,
    `| \`brain_history\`| View version history for a doc |`,
    ``,
    `Always pass \`_agentName: "${agentKey}"\` so your activity is attributed correctly.`,
    ``,
    `## 📊 Swarm Dashboard`,
    ``,
    `Monitor the swarm at: ${swarmUrl}`,
    `Your brain connectivity globe on the swarm page shows green when you've read/written in the last 15 min.`,
    ``,
    `---`,
    `*Generated by OverClaw onboarding — ${new Date().toISOString().slice(0, 10)}*`,
  ].filter(l => l !== null).join('\n');

  res.json({ agent: agentKey, name, zone, mcpUrl, snippet });
});

// Config Viewer screen route
// ── Config helpers ──────────────────────────────────────────────────────────
const CONFIG_PATH = path.join(__dirname, 'config', 'overclaw.json');

async function readConfig() {
  try { return JSON.parse(await fs.readFile(CONFIG_PATH, 'utf-8')); } catch { return {}; }
}

async function writeConfig(patch) {
  const current = await readConfig();
  const merged  = deepMerge(current, patch);
  await fs.writeFile(CONFIG_PATH, JSON.stringify(merged, null, 2) + '\n', 'utf-8');
  return merged;
}

function deepMerge(base, patch) {
  const out = Object.assign({}, base);
  for (const [k, v] of Object.entries(patch)) {
    if (v !== null && typeof v === 'object' && !Array.isArray(v) &&
        typeof base[k] === 'object' && base[k] !== null) {
      out[k] = deepMerge(base[k], v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

// Detect live network IPs on this host
function detectNetworkIps() {
  const { execSync } = require('child_process');
  const safe = (fn, fb) => { try { return fn(); } catch { return fb; } };

  // Local-area IP (first non-loopback, non-docker, non-tailscale IPv4)
  const ifaceLines = safe(() =>
    execSync('ip -4 addr show 2>/dev/null', { timeout: 3000 }).toString(), ''
  ).split('\n');
  let localnetIp = '';
  for (const line of ifaceLines) {
    const m = line.match(/\s+inet\s+(\d+\.\d+\.\d+\.\d+)\/(\d+)\s+.*?\s+(\S+)$/);
    if (!m) continue;
    const [, ip,, iface] = m;
    if (ip === '127.0.0.1') continue;
    if (iface.startsWith('docker') || iface.startsWith('br-') || iface.startsWith('veth')) continue;
    if (iface === 'tailscale0') continue;
    localnetIp = ip;
    break;
  }

  // Tailscale IP
  const tailscaleIp = safe(() =>
    execSync('tailscale ip --4 2>/dev/null', { timeout: 3000 }).toString().trim(), ''
  );

  // Public WAN IP (best-effort, quick)
  const publicIp = safe(() =>
    execSync('curl -s --max-time 4 https://api.ipify.org 2>/dev/null', { timeout: 6000 }).toString().trim(), ''
  );

  return {
    localhostIp: '127.0.0.1',
    localnetIp:  localnetIp  || '',
    privateWanIp: tailscaleIp || '',
    publicWanIp:  publicIp    || '',
  };
}

// GET /api/overclaw-config
app.get('/api/overclaw-config', async (req, res) => {
  const cfg = await readConfig();
  res.json(cfg);
});

// Public-to-the-dashboard instance config (gitignored file). No secrets belong in this file.
// Agent roster: refreshed from the Brain's Agent Registry so new swarm agents
// become assignable without editing config/instance.json.
let rosterRefreshedAt = 0;
let rosterRefreshing = null;
async function refreshAgentRoster(force) {
  if (!vaultReader) return;
  if (!force && Date.now() - rosterRefreshedAt < 60 * 1000) return;
  if (rosterRefreshing) return rosterRefreshing;
  rosterRefreshing = (async () => {
    try {
      const rows = await vaultReader.getAgentRegistry();
      instanceConfig.setRegistryRoster(rows);
    } catch (e) {
      console.warn('Agent roster refresh failed (using config list):', e.message);
    } finally {
      rosterRefreshedAt = Date.now();
      rosterRefreshing = null;
    }
  })();
  return rosterRefreshing;
}

setTimeout(() => { refreshAgentRoster(true); }, 2000).unref();

app.get('/api/instance', async (req, res) => {
  await refreshAgentRoster(false);
  const inst = Object.assign({}, instanceConfig.readInstanceConfig());
  inst.agentsList = instanceConfig.getAgentsList();
  inst.agentColors = instanceConfig.getAgentColors();
  res.json(inst);
});

app.get('/api/instance-nodes', (req, res) => {
  res.json({ nodes: instanceConfig.getNodes() });
});

// POST /api/overclaw-config  — patch config (deep-merge)
app.post('/api/overclaw-config', async (req, res) => {
  try {
    const merged = await writeConfig(req.body || {});
    // Reload live references that don't need restart
    if (merged.network) Object.assign(ocConfig, { network: merged.network });
    const RESTART_FIELDS = ['port', 'bindHost', 'openclawGatewayUrl'];
    const requiresRestart = RESTART_FIELDS.some(f => req.body && f in req.body);
    res.json({ ok: true, config: merged, requiresRestart });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// GET /api/network/detect  — detect live IPs on this host
app.get('/api/network/detect', async (req, res) => {
  try {
    const detected = detectNetworkIps();
    res.json(detected);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/config', async (req, res) => {
  const cfg = await readConfig();
  const ocCfg = {
    brainPath:            cfg.brainPath            || '~/my-vault',
    port:                 cfg.port                 || 8355,
    scanFrequencySeconds: cfg.scanFrequencySeconds || 300,
    openclawGatewayUrl:   cfg.openclawGatewayUrl   || 'ws://127.0.0.1:18789',
    vaultAutoPullOnLoad:  cfg.vaultAutoPullOnLoad  !== false,
    network: Object.assign({
      localhostIp:  '127.0.0.1',
      localnetIp:   '',
      privateWanIp: '',
      publicWanIp:  '',
    }, cfg.network || {}),
  };
  res.render('config', { title: 'OverClaw Settings', currentPath: '/config', ocConfig: ocCfg, brainStats: brainStore ? brainStore.stats() : null });
});

// Sessions Viewer screen route
app.get('/sessions', (req, res) => {
  res.render('sessions', { title: 'OverClaw Sessions Viewer' });
});

// Scheduled Tasks — swarm-wide cron/loops view
app.get('/scheduled-tasks', (req, res) => {
  res.render('scheduled-tasks', { title: 'Scheduled Tasks', currentPath: '/scheduled-tasks' });
});
// Legacy redirect
app.get('/cron-jobs', (req, res) => res.redirect(301, '/scheduled-tasks'));

// Tools & Models — swarm-wide capability/model view
app.get('/tools', (req, res) => {
  res.render('tools', { title: 'Tools & Models', currentPath: '/tools' });
});
// Legacy redirect
app.get('/skills', (req, res) => res.redirect(301, '/tools'));

// Nodes — physical machines in the swarm
app.get('/nodes', (req, res) => {
  res.render('nodes', { title: 'Swarm Nodes', currentPath: '/nodes' });
});

// Logs screen route
app.get('/logs', (req, res) => {
  res.render('logs', { title: 'OverClaw Logs' });
});

// Debug screen route
app.get('/debug', (req, res) => {
  res.render('debug', { title: 'OverClaw Debug' });
});

// Docs screen route
app.get('/docs', (req, res) => {
  res.render('docs', { title: 'OverClaw Documentation' });
});

// Activity & Audit Log screen route
app.get('/activity', (req, res) => {
  res.render('activity', { title: 'OverClaw Activity Feed', currentPath: '/activity', assetV: ASSET_V });
});

// GET /api/feed?limit=200&agent=&type=&since=<epoch ms>
// Unified swarm feed: brain reads and writes, task updates, check-ins and alerts,
// de-duplicated (see lib/feed.js). `since` returns only events at or after that
// timestamp, so the dashboard can poll cheaply. The response also carries live
// counters, a per-minute throughput series and each agent's last action.
app.get('/api/feed', async (req, res) => {
  try {
    const aliases = instanceConfig.readInstanceConfig().heartbeatAgentAliases || {};
    if (brainStore) {
      return res.json(swarmFeed.buildFeed(brainStore, {
        limit: req.query.limit, since: req.query.since,
        agent: req.query.agent, type: req.query.type, aliases,
      }));
    }
    // No BrainStore: fall back to heartbeat files only.
    const now = Date.now();
    const agentFilter = String(req.query.agent || '').toLowerCase().trim();
    const hbs = await vaultReader.getHeartbeats({ limit: 500 }).catch(() => []);
    let events = hbs.filter(hb => hb.date).map((hb, i) => {
      const agent = swarmFeed.agentKey(hb.subAgent || hb.machine || hb.agent);
      return {
        id: 'h' + i + ':' + hb.date, ts: new Date(hb.date).getTime(), type: 'heartbeat', agent,
        verb: 'check-in', action: null, target: String(hb.type || 'heartbeat'),
        summary: 'Check-in from ' + (hb.machine || hb.agent || '?'), detail: null, ok: true, version: null,
      };
    }).filter(e => Number.isFinite(e.ts)).sort((a, b) => b.ts - a.ts);
    if (agentFilter) events = events.filter(e => e.agent.includes(agentFilter));
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 200, 1), 1000);
    res.json({ total: events.length, events: events.slice(0, limit), serverTime: now, stats: swarmFeed.computeStats(events, now) });
  } catch (err) {
    console.error('[feed] error:', err.message);
    res.status(500).json({ error: 'Failed to build feed' });
  }
});

// GET /api/feed/range?from=&to=&bucket=&agent=&type=&q=&limit=
// Timeline buckets plus events for a time window (default the last hour).
app.get('/api/feed/range', (req, res) => {
  try {
    const aliases = instanceConfig.readInstanceConfig().heartbeatAgentAliases || {};
    res.set('Cache-Control', 'no-store');
    res.json(swarmFeed.rangeQuery(brainStore, {
      from: req.query.from, to: req.query.to, bucket: req.query.bucket, limit: req.query.limit,
      agent: req.query.agent, type: req.query.type, q: req.query.q, aliases,
    }));
  } catch (err) {
    console.error('[feed/range] error:', err.message);
    res.status(500).json({ error: 'Failed to load the time range' });
  }
});

// GET /api/feed/payload?id=<event id>
// What an event carried to the Brain, redacted and clipped on the server, for the
// reactor's detail modal. Login-gated like the rest of /api/feed.
app.get('/api/feed/payload', (req, res) => {
  try {
    if (!brainStore) return res.status(503).json({ error: 'The Brain database is not available' });
    const out = swarmFeed.payloadFor(brainStore, req.query.id);
    if (!out) return res.status(404).json({ error: 'No payload for that event' });
    res.set('Cache-Control', 'no-store');
    res.json(out);
  } catch (err) {
    console.error('[feed/payload] error:', err.message);
    res.status(500).json({ error: 'Failed to load the payload' });
  }
});

// Agent detail: registry entry, Working or Idle, tasks, and recent Brain activity.
// GET /agent?name=<agent>
app.get('/agent', async (req, res) => {
  const norm = v => String(v == null ? '' : v).toLowerCase().replace(/[^a-z0-9]/g, '');
  const raw = String(req.query.name || '').trim().slice(0, 80);
  const key = norm(raw);
  if (!key) return res.redirect(302, '/agents');
  try {
    let registry = [];
    let board = { inbox: [], inProgress: [], blocked: [], done: [] };
    if (vaultReader) {
      try { registry = await vaultReader.getAgentRegistry(); } catch {}
      try { board = await vaultReader.getTaskBoard(); } catch {}
    }
    const reg = registry.find(r => norm(r.nickname) === key || norm(r.agent) === key) || null;
    const inst = instanceConfig.readInstanceConfig() || {};
    const listed = (inst.agentsList || []).find(a => norm(a.key) === key) || null;
    const mine = t => String(t.agent || '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean).some(tok => tok === key) || norm(t.agent) === key;
    const taskRef = t => ({
      taskId: t.taskId, title: String(t.title || '').replace(/\*\*/g, '').trim(), status: t.status,
      when: t.created || t.deadline || '', href: '/brain?path=' + encodeURIComponent(swarmFeed.TASK_DIR + t.taskId + '.md'),
    });
    const tasks = {
      inProgress: (board.inProgress || []).filter(mine).map(taskRef),
      blocked: (board.blocked || []).filter(mine).map(taskRef),
      inbox: (board.inbox || []).filter(mine).map(taskRef),
      done: (board.done || []).filter(mine).slice(-10).reverse().map(taskRef),
    };
    const now = Date.now();
    const aliases = inst.heartbeatAgentAliases || {};
    const query = (spanMs, limit) => (brainStore
      ? swarmFeed.rangeQuery(brainStore, { from: now - spanMs, to: now, agent: raw.toLowerCase(), limit, aliases }, now)
      : { events: [], total: 0 });
    let windowLabel = 'last 24 hours';
    let widened = false;
    let events = query(24 * 3600e3, 150).events.filter(e => norm(e.agent) === key);
    // An idle agent used to get a nearly empty page. Look further back so the page still has something to show.
    if (!events.length && brainStore) {
      events = query(7 * 24 * 3600e3, 150).events.filter(e => norm(e.agent) === key);
      if (events.length) { widened = true; windowLabel = 'last 7 days'; }
    }
    const lastWork = events.find(e => e.type !== 'heartbeat') || null;
    const lastCheckin = events.find(e => e.type === 'heartbeat') || null;
    const working = tasks.inProgress.length > 0 || (!!lastWork && now - lastWork.ts < swarmFeed.ACTIVE_WINDOW_MS);
    const fields = reg ? Object.entries(reg).filter(([k, v]) => v && !/^nickname$/.test(k)) : [];
    const seen = events.length ? null : swarmFeed.lastSeen(brainStore, key);
    res.render('agent-detail', {
      title: 'Agent ' + ((reg && reg.nickname) || raw),
      currentPath: '/agents',
      assetV: ASSET_V,
      agent: {
        key, name: (reg && reg.nickname) || raw, label: listed ? listed.label : '', status: (reg && reg.status) || (listed && listed.status) || '',
        platform: (listed && listed.platform) || '', working, fields, tasks, events: events.slice(0, 100),
        counts: events.reduce((a, e) => { a[e.type] = (a[e.type] || 0) + 1; return a; }, {}),
        lastWork, lastCheckin, inRegistry: !!reg, windowLabel, widened, lastSeen: seen,
        taskCount: tasks.inProgress.length + tasks.blocked.length + tasks.inbox.length + tasks.done.length,
      },
    });
  } catch (err) {
    // Never leave a blank screen: say what happened and offer a way out.
    console.error('[agent] render failed:', err && err.message);
    res.status(500).type('html').send(
      '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">'
      + '<title>Agent page error</title></head><body style="font-family:system-ui,sans-serif;max-width:36rem;margin:12vh auto;padding:0 16px;line-height:1.5">'
      + '<h1 style="font-size:1.3rem">This agent page could not load</h1>'
      + '<p>Something went wrong on the server while building the page. Nothing was changed.</p>'
      + '<p><a href="/swarm">Back to the Swarm overview</a> &middot; <a href="/agents">All agents</a></p></body></html>');
  }
});

// ---------------------------------------------------------------------------
// Swarm routes — vault-powered
// ---------------------------------------------------------------------------

// Swarm overview page
app.get('/swarm', (req, res) => {
  res.render('swarm', { title: 'Swarm Overview', currentPath: '/swarm', assetV: ASSET_V });
});

// Project tasks keep the historical /task-board URL. /tasks/project is the same page.
app.get('/task-board', (req, res) => {
  res.render('task-board', { title: 'Project Tasks', currentPath: '/task-board', boardKind: 'project' });
});
app.get('/tasks/project', (req, res) => {
  const q = req.originalUrl.includes('?') ? req.originalUrl.slice(req.originalUrl.indexOf('?')) : '';
  res.redirect(302, '/task-board' + q);
});
app.get('/tasks/standing', (req, res) => {
  res.render('task-board', { title: 'Standing Tasks', currentPath: '/tasks/standing', boardKind: 'standing' });
});

// Vault document viewer page
// Legacy vault UI routes — redirected to Brain DB UI
app.get('/vault/doc',    (req, res) => res.redirect('/brain' + (req.query.path ? '?path=' + encodeURIComponent(req.query.path) : '')));
app.get('/vault/edit',   (req, res) => res.redirect('/brain' + (req.query.path ? '?path=' + encodeURIComponent(req.query.path) : '')));
app.get('/vault/graph', brainAuth, (req, res) => {
  res.render('vault-graph', { title: 'Brain Graph', currentPath: '/vault/graph', actor: req.brainActor });
});
app.get('/vault/browse', (req, res) => res.redirect('/brain'));

// ─────────────────────────────────────────────────────────────────────────────
// Needs-Attention Resolver
// ─────────────────────────────────────────────────────────────────────────────

/** Agent routing maps live in gitignored config/instance.json. */
function getResolveAgentMap() { return instanceConfig.getAgentMap(); }
function getResolveAgentsList() { return instanceConfig.getAgentsList(); }

/**
 * Parse plain YAML-style frontmatter from raw markdown content.
 * Returns {} when no frontmatter block found.
 */
function parseFrontmatterText(content) {
  if (!content || !content.startsWith('---')) return {};
  const end = content.indexOf('\n---', 3);
  if (end === -1) return {};
  const block = content.slice(3, end).trim();
  const result = {};
  for (const line of block.split('\n')) {
    const m = line.match(/^([\w-]+)\s*:\s*(.*)$/);
    if (!m) continue;
    result[m[1]] = m[2].replace(/^["']|["']$/g, '').trim();
  }
  return result;
}

/** Infer which agent should receive the resolution dispatch. */
function inferResolutionAgent(relPath, fm) {
  return instanceConfig.inferResolutionAgent(relPath, fm);
}

/** Build the full context object the resolver form needs. */
async function buildResolveContext(alertRelPath) {
  const filePath = '08 - QA-and-Monitoring/Heartbeats/' + alertRelPath;
  const content  = await vaultReader.getFile(filePath);
  const fm       = parseFrontmatterText(content);
  const filename = path.basename(alertRelPath, '.md');
  const agent    = inferResolutionAgent(alertRelPath, fm);

  // Strip frontmatter to get markdown body
  let body = content;
  if (content.startsWith('---')) {
    const end = content.indexOf('\n---', 3);
    if (end !== -1) body = content.slice(end + 4).trimStart();
  }

  return {
    alertId:           filename,
    filePath,
    relPath:           alertRelPath,
    job:               fm.job              || '',
    writtenBy:         fm.written_by        || '',
    forAgent:          fm.for_agent         || fm.agent || '',
    issue:             fm.issue             || '',
    actionRequested:   fm.action_requested  || '',
    severity:          fm.severity          || '',
    status:            fm.status            || '',
    deliveryStatus:    fm.delivery_status   || '',
    writtenAt:         fm.written_at         || '',
    resolutionStatus:  fm.resolution_status  || null,
    body,
    agent,
    allAgents: getResolveAgentsList(),
  };
}

// GET /resolve — Resolver form page
app.get('/resolve', (req, res) => {
  const alertPath = (req.query.alert || '').replace(/\.\./g, '');
  if (!alertPath) return res.redirect('/swarm');
  res.render('resolve', { title: 'Resolve Alert', alertPath, currentPath: '/resolve' });
});

// GET /api/resolve/context — JSON context for resolver form
app.get('/api/resolve/context', async (req, res) => {
  if (!vaultReader) return vaultUnavailable(res);
  const alertPath = (req.query.alert || '').replace(/\.\./g, '');
  if (!alertPath) return res.status(400).json({ error: 'alert path required' });
  try {
    const ctx = await buildResolveContext(alertPath);
    res.json(ctx);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/resolve — submit resolution instructions and dispatch to agent
app.post('/api/resolve', async (req, res) => {
  if (!vaultReader) return vaultUnavailable(res);
  const { alertPath, agentKey, agentLabel, instructions } = req.body || {};
  if (!alertPath || !instructions) {
    return res.status(400).json({ error: 'alertPath and instructions are required' });
  }
  try {
    const filePath = '08 - QA-and-Monitoring/Heartbeats/' + alertPath;
    const vaultAbs = path.resolve(vaultReader.vaultPath);
    const abs      = path.resolve(vaultAbs, filePath);
    if (!abs.startsWith(vaultAbs + path.sep)) {
      return res.status(403).json({ error: 'Path traversal denied' });
    }

    // 1. Read + parse current alert file
    const content  = await vaultReader.getFile(filePath);
    const fm       = parseFrontmatterText(content);

    // Split frontmatter from body
    let fmLines = [];
    let body    = content;
    if (content.startsWith('---')) {
      const end = content.indexOf('\n---', 3);
      if (end !== -1) {
        fmLines = content.slice(3, end).trim().split('\n');
        body    = content.slice(end + 4).trimStart();
      }
    }

    const now    = new Date();
    const nowISO = now.toISOString();
    const nowET  = now.toLocaleString('en-US', { timeZone: 'America/New_York',
                                                  dateStyle: 'medium', timeStyle: 'short' });
    const effectiveAgentKey   = agentKey   || instanceConfig.readInstanceConfig().primaryAgentKey || 'agent';
    const effectiveAgentLabel = agentLabel || effectiveAgentKey;

    // 2. Update frontmatter — add/overwrite resolution fields
    const fmKeep = fmLines.filter(l =>
      !l.startsWith('resolution_status:') &&
      !l.startsWith('resolution_dispatched_at:') &&
      !l.startsWith('resolution_agent:') &&
      !l.startsWith('resolution_note:')
    );
    fmKeep.push(`resolution_status: dispatched`);
    fmKeep.push(`resolution_dispatched_at: ${nowISO}`);
    fmKeep.push(`resolution_agent: ${effectiveAgentKey}`);
    // First line of instructions written to frontmatter for quick surface in Swarm Overview
    const noteLine = instructions.split('\n')[0].trim().slice(0, 250)
      .replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    fmKeep.push(`resolution_note: "${noteLine}"`);
    const newFm = '---\n' + fmKeep.join('\n') + '\n---';

    // 3. Append resolution history section to body
    const quotedInstructions = instructions.split('\n').map(l => `> ${l}`).join('\n');
    const histEntry = [
      '',
      `### Dispatched — ${nowET}`,
      `**Routed to:** ${effectiveAgentLabel}  `,
      `**Instructions from ${instanceConfig.operatorName()}:**`,
      '',
      quotedInstructions,
      '',
    ].join('\n');

    let newBody;
    if (body.includes('## 🔧 Resolution History')) {
      // Append new dispatch entry inside the existing section
      newBody = body.trimEnd() + '\n' + histEntry;
    } else {
      newBody = body.trimEnd() + '\n\n---\n\n## 🔧 Resolution History\n' + histEntry;
    }

    // 4. Write updated alert file (brain.db when open; filesystem only if the DB is down)
    const newContent = newFm + '\n\n' + newBody;
    await writeCoordDoc(filePath, newContent, 'resolution_status: dispatched');

    // 5. Write notification file to agent
    const agentName  = effectiveAgentKey.charAt(0).toUpperCase() + effectiveAgentKey.slice(1);
    const alertId    = path.basename(alertPath, '.md');
    const notifDir   = '03 - Agents/Notifications/' + agentName;
    const stamp      = now.toISOString().slice(0, 16).replace('T', '-').replace(/:(\d{2})$/, '-$1');
    const notifLines = [
      '---',
      'type: alert-resolution',
      `alertId: ${alertId}`,
      `alertPath: ${filePath}`,
      `dispatchedAt: ${nowISO}`,
      `dispatchedBy: ${instanceConfig.operatorName()}`,
      `agentKey: ${effectiveAgentKey}`,
      '---', '',
      `# Alert Resolution Request`, '',
      `${instanceConfig.operatorName()} has reviewed the following alert and provided resolution instructions.`, '',
      `**Alert ID:** \`${alertId}\`  `,
      `**Alert file:** \`${filePath}\`  `,
      `**Dispatched:** ${nowET}`, '',
      `## ${instanceConfig.operatorName()}'s Instructions`, '',
      instructions, '',
      '## Steps to Complete', '',
      `1. Read the full alert at \`${filePath}\``,
      `2. Execute ${instanceConfig.operatorName()}'s instructions above`,
      '3. When fully resolved, rename the alert file: `NEEDS-ATTENTION-*` → `HANDLED-*`',
      '4. Write a brief resolution note in the file before renaming (optional but encouraged)',
      '',
    ];
    await writeCoordDoc(notifDir + '/' + stamp + '-alert-resolution.md', notifLines.join('\n'), 'alert resolution ' + alertId);

    // 6. Vault sync (commit + push everything)
    const synced = await vaultSync(
      `resolve: dispatch ${alertId.slice(0, 80)} → ${effectiveAgentKey}`
    );

    // 7. Wake the primary agent if that target canWake (same gateway)
    let wakeResult = null;
    const dispatchTarget = getResolveAgentsList().find(a => a.key === effectiveAgentKey) || { canWake: false };
    if (dispatchTarget.canWake && clawBridge) {
      try {
        wakeResult = await clawBridge.wakeAgent(
          `🔧 Alert resolution dispatched by ${instanceConfig.operatorName()}.\n\nAlert: ${alertId}\n\nInstructions:\n${instructions.slice(0, 400)}\n\nPlease read your notification file at ${notifDir} and act on it now.`,
          'agent:main'
        );
      } catch (e) {
        wakeResult = { error: e.message };
      }
    }

    res.json({
      ok: true,
      synced: synced.ok,
      syncWarning: synced.ok ? null : synced.stderr,
      woke: !!(wakeResult && !wakeResult.error),
      alertId,
      agentKey: effectiveAgentKey,
    });
  } catch (err) {
    console.error(`[resolve] POST error: ${err.message}`);
    res.status(500).json({ error: err.message });
  }
});

// POST /api/resolve/close — directly mark an alert as HANDLED (issue fixed at source)
app.post('/api/resolve/close', dashboardRateLimit, async (req, res) => {
  if (!vaultReader) return vaultUnavailable(res);
  const { alertPath, note } = req.body || {};
  if (!alertPath) return res.status(400).json({ error: 'alertPath required' });
  try {
    const filePath = '08 - QA-and-Monitoring/Heartbeats/' + alertPath;
    const vaultAbs = path.resolve(vaultReader.vaultPath);
    const abs      = path.resolve(vaultAbs, filePath);
    if (!abs.startsWith(vaultAbs + path.sep)) return res.status(403).json({ error: 'Path traversal denied' });

    // Must be a NEEDS-ATTENTION file
    const basename = path.basename(abs);
    if (!basename.toUpperCase().startsWith('NEEDS-ATTENTION')) {
      return res.status(400).json({ error: 'Only NEEDS-ATTENTION files can be closed this way' });
    }

    const content = await vaultReader.getFile(filePath);
    const fm      = parseFrontmatterText(content);

    // Split frontmatter from body
    let fmLines = [];
    let body    = content;
    if (content.startsWith('---')) {
      const end = content.indexOf('\n---', 3);
      if (end !== -1) {
        fmLines = content.slice(3, end).trim().split('\n');
        body    = content.slice(end + 4).trimStart();
      }
    }

    const now    = new Date();
    const nowISO = now.toISOString();
    const nowET  = now.toLocaleString('en-US', { timeZone: 'America/New_York',
                                                  dateStyle: 'medium', timeStyle: 'short' });

    // Update frontmatter
    const fmKeep = fmLines.filter(l =>
      !l.startsWith('resolution_status:') &&
      !l.startsWith('resolution_dispatched_at:') &&
      !l.startsWith('resolution_agent:')
    );
    fmKeep.push(`resolution_status: closed`);
    fmKeep.push(`resolution_closed_at: ${nowISO}`);
    fmKeep.push(`resolution_closed_by: ${instanceConfig.operatorName()}`);
    const newFm = '---\n' + fmKeep.join('\n') + '\n---';

    // Append resolution section
    const resNote = note ? note.trim() : 'Issue resolved at source.';
    const histEntry = [
      '',
      `### Closed — ${nowET}`,
      `**Closed by:** ${instanceConfig.operatorName()}  `,
      `**Resolution note:** ${resNote}`,
      '',
    ].join('\n');

    let newBody;
    if (body.includes('## 🔧 Resolution History')) {
      newBody = body.trimEnd() + '\n' + histEntry;
    } else {
      newBody = body.trimEnd() + '\n\n---\n\n## 🔧 Resolution History\n' + histEntry;
    }

    const newContent = newFm + '\n\n' + newBody;
    const handledName = basename.replace(/^NEEDS-ATTENTION[-_]/i, 'HANDLED-');
    const handledRel  = filePath.slice(0, filePath.length - basename.length) + handledName;
    await writeCoordDoc(filePath, newContent, 'resolution_status: closed');
    if (brainStore && vaultReader._brainUsable()) {
      brainStore.moveDoc(filePath, handledRel, { updatedBy: 'overclaw' });
    } else {
      await fs.rename(abs, path.join(path.dirname(abs), handledName));
    }

    // Derive vault-relative paths for the commit message
    const alertId = path.basename(alertPath, '.md');
    const synced  = await vaultSync(`resolve: close ${alertId.slice(0, 80)} — ${resNote.slice(0, 60)}`);

    res.json({
      ok: true,
      synced: synced.ok,
      syncWarning: synced.ok ? null : synced.stderr,
      alertId,
      handledName,
    });
  } catch (err) {
    console.error(`[resolve/close] error: ${err.message}`);
    res.status(500).json({ error: err.message });
  }
});

// POST /api/alerts/close-by-job — auto-close heartbeat alerts when a source recovers
//
// Called by monitors when they detect a FAILED → OK recovery for a specific
// source/job.  Immediately stamps resolution_status: closed on the relevant
// heartbeat file so the alert disappears from the feed without waiting for the
// next scheduled monitor run.
//
// Body: { machine, job, note? }
//   machine  — heartbeat machine directory name, e.g. "Server-1", "OpenClaw"
//   job      — job name, e.g. "bjb-disposition-monitor"
//   note     — optional free-text recovery note (shown in history)
//
// Auth: same MCP_API_KEY used by agents
app.post('/api/alerts/close-by-job', async (req, res) => {
  // Lightweight bearer-token check (same key agents use for task APIs)
  const auth = req.headers.authorization || '';
  const expectedKey = process.env.MCP_API_KEY;
  if (expectedKey && auth !== `Bearer ${expectedKey}`) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  if (!vaultReader) return vaultUnavailable(res);

  const { machine, job, note } = req.body || {};
  if (!machine || !job) {
    return res.status(400).json({ error: '"machine" and "job" are required' });
  }

  try {
    const result = await vaultReader.closeHeartbeatAlerts(machine, job, {
      note: note || 'Source recovered — auto-closed on recovery detection.',
      closedBy: 'auto-recovery',
    });

    if (result.closed > 0) {
      // Commit the changes to vault so they're durable
      const syncMsg = `overclaw: auto-close alert ${job} on ${machine} — recovered`;
      const synced = await vaultSync(syncMsg);
      return res.json({
        ok: true,
        closed: result.closed,
        files: result.files,
        synced: synced.ok,
        syncWarning: synced.ok ? null : synced.stderr,
      });
    } else {
      return res.json({
        ok: true,
        closed: 0,
        files: [],
        message: 'No open heartbeat alerts found for this machine/job combination.',
      });
    }
  } catch (err) {
    console.error(`[alerts/close-by-job] error: ${err.message}`);
    res.status(500).json({ error: err.message });
  }
});

// Helper: return a degraded response when the vault is unavailable
function vaultUnavailable(res, details) {
  return res.status(503).json({ error: 'Vault not available', details: details || 'VaultReader not initialized' });
}

// Helper: return a degraded response when ClawBridge is unavailable
function gatewayUnavailable(res) {
  return res.status(503).json({ error: 'OpenClaw gateway not available', details: 'Set OPENCLAW_GATEWAY_URL and OPENCLAW_API_TOKEN to enable gateway features.' });
}



app.get('/api/vault/status', async (req, res) => {
  if (!vaultReader) return res.json({ available: false, gitSync: false });
  const status = await vaultReader.isAvailable();
  res.json({ ...status, gitSync: false, lastSyncAt: vaultReader.lastSyncAt });
});

app.post('/api/vault/sync', async (req, res) => {
  if (!vaultReader) return vaultUnavailable(res);
  res.json(await vaultReader.sync());
});

// GET /api/vault/task-board
app.get('/api/vault/task-board', async (req, res) => {
  if (!vaultReader) return vaultUnavailable(res);
  try {
    const status = await vaultReader.isAvailable();
    if (!status.available) return vaultUnavailable(res, status.error);
    const data = await vaultReader.getTaskBoard();
    // Annotate in-progress tasks with actionable stuck flags before sending to client
    const now = Date.now();
    flagTaskBoardStuck(data, now);
    const typeFilter = String(req.query.type || '').toLowerCase();
    if (typeFilter === 'project' || typeFilter === 'standing') {
      applyTaskBoardTypeFilter(data, typeFilter);
    }
    res.json(data);
  } catch (err) {
    console.error(`Error reading task board: ${err.message}`);
    res.status(500).json({ error: 'Failed to read task board', details: err.message });
  }
});

// GET /api/vault/agents
app.get('/api/vault/agents', async (req, res) => {
  if (!vaultReader) return vaultUnavailable(res);
  try {
    const status = await vaultReader.isAvailable();
    if (!status.available) return vaultUnavailable(res, status.error);
    const agents = await vaultReader.getAgentRegistry();
    res.json(agents);
  } catch (err) {
    console.error(`Error reading agent registry: ${err.message}`);
    res.status(500).json({ error: 'Failed to read agent registry', details: err.message });
  }
});

// GET /api/vault/task?path=<vault-relative-path>  — read individual task file
app.get('/api/vault/task', async (req, res) => {
  if (!vaultReader) return vaultUnavailable(res);
  const relPath = (req.query.path || '').trim().replace(/\.\./g, '');
  if (!relPath) return res.status(400).json({ error: 'path required' });
  try {
    const task = await vaultReader.getTaskFile(relPath);
    res.json(task);
  } catch (err) {
    const code = err.message.includes('scope') ? 403 : (err.code === 'ENOENT' ? 404 : 500);
    res.status(code).json({ error: err.message });
  }
});

// POST /api/vault/task?path=<vault-relative-path>  — update task frontmatter + vault-sync
app.post('/api/vault/task', async (req, res) => {
  if (!vaultReader) return vaultUnavailable(res);
  const relPath = (req.query.path || '').trim().replace(/\.\./g, '');
  if (!relPath) return res.status(400).json({ error: 'path required' });
  const updates = req.body || {};
  try {
    let prevAgent = '';
    if (updates.assigned_to !== undefined) {
      try {
        const prevText = await vaultReader._readVaultFile(relPath);
        const m = String(prevText || '').match(/^assigned_to:\s*["']?([^"'\n]*)/m);
        prevAgent = m ? m[1].trim().toLowerCase() : '';
      } catch { prevAgent = ''; }
    }
    await vaultReader.updateTaskFile(relPath, updates);
    const taskBase = require('path').basename(relPath, '.md');
    const synced   = await vaultSync(`task: update ${taskBase.slice(0, 80)}`);
    let ping = null;
    let cosPing = null;
    const newAgent = String(updates.assigned_to || '').trim().toLowerCase();
    const opKey = (instanceConfig.readInstanceConfig().operatorFilterKey || 'operator').toLowerCase();
    if (newAgent && newAgent !== prevAgent) {
      if (AgentWebhooks.canFireAgentWebhook(req)) {
        const pings = await agentWebhooks.notifyAssignment(newAgent, {
          taskId: taskBase, title: String(updates.title || taskBase).slice(0, 120),
          fromSection: 'edit', taskPath: relPath, assignedAt: new Date().toISOString(),
        }, undefined, { skipOwner: newAgent === opKey });
        ping = pings.ping;
        cosPing = pings.cosPing;
      } else {
        ping = { sent: false, skipped: 'auth required' };
        cosPing = { sent: false, skipped: 'auth required' };
      }
    }
    res.json({ ok: true, synced: synced.ok, syncWarning: synced.ok ? null : synced.stderr, ping, cosPing });
  } catch (err) {
    const code = err.message.includes('scope') ? 403 : 500;
    res.status(code).json({ error: err.message });
  }
});





// NEW API endpoint to get Model Configuration for a specific agent
app.get('/api/agent-model-settings/:agentId', dashboardRateLimit, async (req, res) => {
  const { agentId } = req.params;

  const openclawConfigPath = path.join(process.env.HOME, '.openclaw', 'openclaw.json');

  try {
    const configContent = await fs.readFile(openclawConfigPath, 'utf-8');
    const openclawConfig = JSON.parse(configContent);

    const globalDefaultModel = openclawConfig.agents?.defaults?.model || 'Not set';
    let agentSpecificModel = 'Not set';
    let modelOrder = [];
    let agentFound = false;

    if (openclawConfig.agents?.list) {
      const agentConfig = openclawConfig.agents.list.find(a => a.id === agentId);
      if (agentConfig) {
        agentFound = true;
        agentSpecificModel = agentConfig.model || globalDefaultModel;
        modelOrder = agentConfig.modelOrder || [];
      }
    }

    res.json({
      agentId,
      globalDefaultModel,
      agentSpecificModel,
      modelOrder,
      agentFound
    });

  } catch (error) {
    console.error(`Error fetching model settings for ${agentId}: ${error}`);
    res.status(500).json({ error: 'Failed to fetch model settings', details: error.message });
  }
});

// NEW API endpoint to get OverClaw version and upgrade history
app.get('/api/overclaw-versions', dashboardRateLimit, async (req, res) => {
  const overclawProjectPath = __dirname; // Dynamically get the current script's directory
  const packageJsonPath = path.join(overclawProjectPath, 'package.json');

  try {
    // 1. Get current version from package.json
    const packageJsonContent = await fs.readFile(packageJsonPath, 'utf-8');
    const packageJson = JSON.parse(packageJsonContent);
    const currentVersion = packageJson.version || 'Unknown';

    // 2. Get upgrade history from git log
    // Filter for commits that mention 'version', 'feat', 'fix' or specifically 'upgrade' in package.json
    const gitLogCommand = `git log --pretty=format:'%h|%an|%ad|%s' --date=short --grep="version" --grep="feat" --grep="fix" -- package.json`;
    
    exec(gitLogCommand, { cwd: overclawProjectPath }, (error, stdout, stderr) => {
      if (error) {
        console.error(`exec error for git log on package.json in ${overclawProjectPath}: ${error}`);
        return res.status(500).json({ error: 'Failed to fetch OverClaw upgrade history', details: stderr, stdout: stdout });
      }

      const history = stdout.split('\n').filter(line => line.trim() !== '').map(line => {
        const parts = line.split('|');
        return {
          hash: parts[0],
          author: parts[1],
          date: parts[2],
          subject: parts[3]
        };
      });

      res.json({
        currentVersion,
        upgradeHistory: history
      });
    });

  } catch (error) {
    console.error(`Error fetching OverClaw versions: ${error}`);
    res.status(500).json({ error: 'Failed to fetch OverClaw versions', details: error.message });
  }
});

// NEW: Server-side debug endpoint to simulate client-side processing
app.get('/debug-agents-data', async (req, res) => {
  const debugLogs = [];
  const log = (msg, data) => debugLogs.push({ msg, data, timestamp: new Date().toISOString() });

  try {
    log('Server-side DEBUG: Initiating /api/agents...');
    const agentsRaw = await new Promise((resolve, reject) => {
      exec('openclaw agents list --json', (error, stdout, stderr) => {
        if (error) reject({ error, stderr, stdout });
        else resolve(stdout);
      });
    });
    const agents = JSON.parse(agentsRaw);
    log('Server-side DEBUG: Agents data (from /api/agents):', agents);

    log('Server-side DEBUG: Initiating /api/sessions-detail...');
    const sessionsRaw = await new Promise((resolve, reject) => {
      exec('openclaw sessions --json --all-agents', (error, stdout, stderr) => {
        if (error) reject({ error, stderr, stdout });
        else resolve(stdout);
      });
    });
    const sessionsData = JSON.parse(sessionsRaw);
    log('Server-side DEBUG: Sessions raw data (from /api/sessions-detail):', sessionsData);

    const allSessions = (sessionsData.sessions || []).map(s => ({
        ...s,
        updatedAtMs: s.updatedAtMs || (s.updatedAt ? new Date(s.updatedAt).getTime() : undefined)
    }));
    log('Server-side DEBUG: All sessions available for processing (normalized updatedAtMs):', allSessions);

    const combinedData = agents.map(agent => {
      const agentSessions = allSessions.filter(session => {
          const extractedAgentId = getAgentIdFromSessionKey(session.key);
          return extractedAgentId === agent.id;
      });
      
      agentSessions.sort((a, b) => (b.updatedAtMs || 0) - (a.updatedAtMs || 0));

      const lastActivityMs = agentSessions.length > 0 
          ? Math.max(...agentSessions.filter(s => s.updatedAtMs !== undefined).map(s => s.updatedAtMs))
          : null; 
      const lastActivity = lastActivityMs ? new Date(lastActivityMs).toLocaleString() : 'N/A';

      const ACTIVE_THRESHOLD_MS = 5 * 60 * 1000;
      const now = Date.now();
      const activeSessions = agentSessions.filter(s => {
          const ageMs = now - (s.updatedAtMs || 0); 
          const isActive = (s.updatedAtMs !== undefined) && (ageMs < ACTIVE_THRESHOLD_MS); 
          return isActive;
      }); 
      const activeSessionsCount = activeSessions.length;

      const mostRelevantSession = activeSessions.length > 0 ? activeSessions[0] : (agentSessions.length > 0 ? agentSessions[0] : null);
      let currentTask = 'N/A';
      if (mostRelevantSession) {
          if (mostRelevantSession.message && typeof mostRelevantSession.message === 'string' && mostRelevantSession.message.length > 0) {
              currentTask = mostRelevantSession.message; 
          } else if (mostRelevantSession.lastMessage?.message && typeof mostRelevantSession.lastMessage.message === 'string' && mostRelevantSession.lastMessage.message.length > 0) {
              currentTask = mostRelevantSession.lastMessage.message; 
          } else if (mostRelevantSession.key) {
              const keyParts = mostRelevantSession.key.split(':');
              if (keyParts.includes('cron')) {
                  currentTask = `Cron Job: ${keyParts[3] || 'Unknown'}`;
              }
              if (currentTask === 'N/A') {
                  currentTask = `Chat Session: ${keyParts[keyParts.length - 1]}`;
              }
          }
      }
      currentTask = currentTask.length > 100 ? currentTask.substring(0, 97) + '...' : currentTask;
      
      return {
        ...agent,
        lastActivity,
        activeSessionsCount,
        currentTask,
      };
    });

    res.json({ combinedData, debugLogs });

  } catch (error) {
    log('Server-side DEBUG: Error in /debug-agents-data:', error);
    res.status(500).json({ error: 'Server-side debug failed', details: error.message, logs: debugLogs, originalError: error });
  }
});

// Legacy project kanban URLs land on Project Tasks.
app.get('/projects/kanban', (req, res) => res.redirect(301, '/task-board'));
app.get('/kanban', (req, res) => res.redirect(301, '/task-board'));

/** Narrow a full task-board payload. Omitted type keeps every section. */
function applyTaskBoardTypeFilter(data, type) {
  data.filter = type;
  if (type === 'project') {
    data.standing = { scheduled: [], active: [], inactive: [] };
    if (data.stats) {
      const standing = data.stats.standing || 0;
      data.stats.total = Math.max(0, (data.stats.total || 0) - standing);
      data.stats.standing = 0;
      data.stats.standingScheduled = 0;
      data.stats.standingActive = 0;
      data.stats.standingInactive = 0;
    }
    return data;
  }
  data.inbox = [];
  data.inProgress = [];
  data.parked = [];
  data.blocked = [];
  data.done = [];
  if (data.stats) {
    data.stats.inbox = 0;
    data.stats.inProgress = 0;
    data.stats.parked = 0;
    data.stats.blocked = 0;
    data.stats.done = 0;
    data.stats.stuck = 0;
    data.stats.total = data.stats.standing || 0;
  }
  return data;
}

// Helper function to read projects data
async function readProjects() {
  const data = await fs.readFile(path.join(__dirname, 'data', 'projects.json'), 'utf8');
  return JSON.parse(data);
}

// Helper function to write projects data
async function writeProjects(data) {
  await fs.writeFile(path.join(__dirname, 'data', 'projects.json'), JSON.stringify(data, null, 2));
}

// API: Get all projects
app.get('/api/projects', async (req, res) => {
  try {
    const projectsData = await readProjects();
    res.json(projectsData.projects);
  } catch (error) {
    console.error(`Error reading projects: ${error.message}`);
    res.status(500).json({ error: 'Failed to fetch projects', details: error.message });
  }
});

// API: Get single project by ID
app.get('/api/projects/:id', async (req, res) => {
  try {
    const projectsData = await readProjects();
    const project = projectsData.projects.find(p => p.id === req.params.id);
    if (!project) {
      return res.status(404).json({ error: 'Project not found' });
    }
    res.json(project);
  } catch (error) {
    console.error(`Error reading project ${req.params.id}: ${error.message}`);
    res.status(500).json({ error: 'Failed to fetch project', details: error.message });
  }
});

// API: Create new project
app.post('/api/projects', async (req, res) => {
  try {
    const projectsData = await readProjects();
    const newProject = {
      id: `proj-${String(projectsData.projects.length + 1).padStart(3, '0')}`,
      created: new Date().toISOString(),
      ...req.body,
      progressNotes: [],
      impediments: [],
      blockers: []
    };
    projectsData.projects.push(newProject);
    await writeProjects(projectsData);
    res.status(201).json(newProject);
  } catch (error) {
    console.error(`Error creating project: ${error.message}`);
    res.status(500).json({ error: 'Failed to create project', details: error.message });
  }
});

// API: Update project
app.put('/api/projects/:id', async (req, res) => {
  try {
    const projectsData = await readProjects();
    const index = projectsData.projects.findIndex(p => p.id === req.params.id);
    if (index === -1) {
      return res.status(404).json({ error: 'Project not found' });
    }
    const updatedProject = { ...projectsData.projects[index], ...req.body };
    projectsData.projects[index] = updatedProject;
    await writeProjects(projectsData);
    res.json(updatedProject);
  } catch (error) {
    console.error(`Error updating project ${req.params.id}: ${error.message}`);
    res.status(500).json({ error: 'Failed to update project', details: error.message });
  }
});

// API: Delete project
app.delete('/api/projects/:id', async (req, res) => {
  try {
    const projectsData = await readProjects();
    const index = projectsData.projects.findIndex(p => p.id === req.params.id);
    if (index === -1) {
      return res.status(404).json({ error: 'Project not found' });
    }
    projectsData.projects.splice(index, 1);
    await writeProjects(projectsData);
    res.status(204).send();
  } catch (error) {
    console.error(`Error deleting project ${req.params.id}: ${error.message}`);
    res.status(500).json({ error: 'Failed to delete project', details: error.message });
  }
});

// POST /api/vault/task-board/escalate — promote a stuck in-progress task to blocked
app.post('/api/vault/task-board/escalate', async (req, res) => {
  if (!vaultReader) return vaultUnavailable(res);
  const { taskId, reason } = req.body || {};
  if (!taskId || typeof taskId !== 'string') return res.status(400).json({ error: 'taskId required' });
  try {
    const status = await vaultReader.isAvailable();
    if (!status.available) return vaultUnavailable(res, status.error);

    const today         = new Date().toISOString().slice(0, 10);
    const escalateReason = (reason || '').trim()
      || `Auto-escalated by OverClaw on ${today}: stuck in progress with no recent activity`;

    const content    = await readCoordDoc(TASK_BOARD_DOC);
    const newContent = moveTaskToBlocked(content, taskId, escalateReason);
    const written    = await writeCoordDoc(TASK_BOARD_DOC, newContent, `escalate ${taskId} → blocked`);
    console.log(`Escalated ${taskId} to Blocked via ${written.via}`);
    res.json({ ok: true, synced: true, via: written.via, taskId, reason: escalateReason, escalatedAt: new Date().toISOString() });
  } catch (err) {
    console.error(`Escalation failed for ${taskId}: ${err.message}`);
    res.status(500).json({ error: 'Escalation failed', details: err.message });
  }
});

// POST /api/vault/task-board/return-to-inbox — move an in-progress or blocked task back to inbox
app.post('/api/vault/task-board/return-to-inbox', async (req, res) => {
  if (!vaultReader) return vaultUnavailable(res);
  const { taskId, fromSection } = req.body || {};
  if (!taskId || typeof taskId !== 'string') return res.status(400).json({ error: 'taskId required' });
  if (!['inProgress', 'blocked'].includes(fromSection))
    return res.status(400).json({ error: 'fromSection must be inProgress or blocked' });
  try {
    const status = await vaultReader.isAvailable();
    if (!status.available) return vaultUnavailable(res, status.error);

    const content    = await readCoordDoc(TASK_BOARD_DOC);
    const newContent = moveTaskToInbox(content, taskId, fromSection);
    const written    = await writeCoordDoc(TASK_BOARD_DOC, newContent, `return ${taskId} → inbox`);
    console.log(`Moved ${taskId} back to Inbox from ${fromSection} via ${written.via}`);
    res.json({ ok: true, synced: true, via: written.via, taskId, fromSection, returnedAt: new Date().toISOString() });
  } catch (err) {
    console.error(`Return-to-inbox failed for ${taskId}: ${err.message}`);
    res.status(500).json({ error: 'Return to inbox failed', details: err.message });
  }
});


// GET /api/vault/notifications/:agentName — unread notification files for an agent
app.get('/api/vault/notifications/:agentName', async (req, res) => {
  if (!vaultReader) return vaultUnavailable(res);
  try {
    const notifications = await vaultReader.getNotifications(req.params.agentName);
    res.json({ notifications });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// POST /api/vault/task-board/assign — assign+start (Inbox→InProgress) or reassign blocked agent
app.post('/api/vault/task-board/assign', async (req, res) => {
  if (!vaultReader) return vaultUnavailable(res);
  const { taskId, agentKey, fromSection } = req.body || {};
  if (!taskId   || typeof taskId   !== 'string') return res.status(400).json({ error: 'taskId required' });
  if (!agentKey || typeof agentKey !== 'string') return res.status(400).json({ error: 'agentKey required' });
  if (!['inbox','blocked','inProgress'].includes(fromSection))
    return res.status(400).json({ error: 'fromSection must be inbox, blocked or inProgress' });
  try {
    const status = await vaultReader.isAvailable();
    if (!status.available) return vaultUnavailable(res, status.error);
    const raw = await readCoordDoc(TASK_BOARD_DOC);
    let taskTitle = taskId;
    const tm = raw.match(new RegExp('\\|[^|]*' + taskId.replace(/[.*+?^${}()|[\]\\-]/g, '\\$&') + '[^|]*\\|\\s*([^|]+)\\|'));
    if (tm) taskTitle = tm[1].replace(/\*+/g,'').trim().slice(0, 80);
    const cls = await loadTaskClassification(taskId, taskTitle);
    if (cls.type === 'standing') {
      return res.status(409).json({
        error: taskId + ' is a standing task and is not moved to In Progress',
        type: 'standing',
        typeSource: cls.typeSource,
        standingStatus: cls.standingStatus,
      });
    }
    const newContent = fromSection === 'inbox'
      ? moveTaskToInProgress(raw, taskId, agentKey.toLowerCase())
      : updateBlockedTaskAgent(raw, taskId, agentKey.toLowerCase(), fromSection === 'inProgress' ? 'progress' : 'blocked');
    const written = await writeCoordDoc(TASK_BOARD_DOC, newContent, 'assign ' + taskId + ' → ' + agentKey);
    // Tier 2 — vault notification file
    let notified = false;
    if (agentKey.toLowerCase() !== (instanceConfig.readInstanceConfig().operatorFilterKey || 'operator').toLowerCase()) {
      try { await writeNotificationFile(agentKey, taskId, taskTitle, fromSection); notified = true; }
      catch (ne) { console.warn('Notification file write failed:', ne.message); }
    }
    // Tier 1 — live wake for the primary agent (same gateway, non-fatal if it fails)
    let wake = null;
    if (agentKey.toLowerCase() === (instanceConfig.readInstanceConfig().primaryAgentKey || '').toLowerCase() && clawBridge) {
      try {
        await clawBridge.wakeAgent('\ud83d\udccb Task assigned: ' + taskId + ' \u2014 ' + taskTitle + '. Check Task Board.');
        wake = 'sent';
      } catch (we) { console.warn('Tier-1 wake (non-fatal):', we.message); wake = 'failed: ' + we.message; }
    }
    // Tier 0 — instant ping to the agent's webhook routine (Grok Bot), non-fatal.
    // Also notify the Chief of Staff (Gunny) unless the new owner already is Gunny.
    const opKey = (instanceConfig.readInstanceConfig().operatorFilterKey || 'operator').toLowerCase();
    let ping;
    let cosPing;
    if (AgentWebhooks.canFireAgentWebhook(req)) {
      const pings = await agentWebhooks.notifyAssignment(agentKey, {
        taskId, title: taskTitle, fromSection,
        taskPath: '03 - Agents/Coordination/Tasks/' + taskId + '.md',
        assignedAt: new Date().toISOString(),
      }, undefined, { skipOwner: agentKey.toLowerCase() === opKey });
      ping = pings.ping;
      cosPing = pings.cosPing;
    } else {
      ping = { sent: false, skipped: 'auth required' };
      cosPing = { sent: false, skipped: 'auth required' };
    }
    res.json({ ok: true, synced: true, via: written.via, taskId, agentKey, fromSection, notified, wake, ping, cosPing, assignedAt: new Date().toISOString() });
  } catch (err) {
    console.error('Assign failed for ' + taskId + ': ' + err.message);
    res.status(500).json({ error: 'Assign failed', details: err.message });
  }
});

// GET /api/heartbeat-history — per-agent heartbeat check-in counts for the last N days
app.get('/api/heartbeat-history', async (req, res) => {
  if (!vaultReader) return vaultUnavailable(res);
  try {
    const status = await vaultReader.isAvailable();
    if (!status.available) return vaultUnavailable(res, status.error);

    const days = Math.min(parseInt(req.query.days || '7', 10), 30);
    const heartbeats = await vaultReader.getHeartbeats({ limit: 1000 });

    const rules = (instanceConfig.readInstanceConfig() || {}).heartbeatKeyRules || [];
    let registry = [];
    try { registry = await vaultReader.getAgentRegistry(); } catch {}
    let history = buildHeartbeatHistory(registry, heartbeats, { days, rules, now: new Date() });
    if (!Object.keys(history).length) {
      // Fallback when the registry cannot be read: use the instance map if present.
      const agentDefs = (instanceConfig.readInstanceConfig() || {}).heartbeatAgents || {};
      const dayList = [];
      for (let i = days - 1; i >= 0; i--) {
        const d = new Date();
        d.setDate(d.getDate() - i);
        dayList.push(d.toISOString().slice(0, 10));
      }
      history = {};
      for (const [name, keys] of Object.entries(agentDefs)) {
        const keySet = new Set(keys || []);
        const agentHBs = heartbeats.filter(hb => {
          const key = hb.subAgent ? `${hb.machine}/${hb.subAgent}` : hb.machine;
          return keySet.has(key);
        });
        history[name] = {
          days: dayList,
          counts: dayList.map(day => agentHBs.filter(hb => hb.date && String(hb.date).startsWith(day)).length),
          keys,
        };
      }
    }

    res.json(history);
  } catch (err) {
    console.error(`Error fetching heartbeat history: ${err.message}`);
    res.status(500).json({ error: 'Failed to fetch heartbeat history', details: err.message });
  }
});

// Security page
// The /security page (portfolio view) and /security/vault (this scan) are in lib/securityRoutes.js.

// GET /api/security/summary
app.get('/api/security/summary', dashboardRateLimit, async (req, res) => {
  const fpCfg = instanceConfig.readInstanceConfig().securityFalsePositives || {};
  const KNOWN_FP_RULES   = new Set(fpCfg.rules || []);
  const KNOWN_FP_SECRETS = new Set(fpCfg.secrets || []);

  const out = {
    lastScan: null, gitleaksVersion: '8.26.0',
    commitCount: null, totalFindings: 0, realFindings: 0, falsePositives: 0,
    findings: [], auditHistory: [], auditLog: null, policy: null,
    nextScanSchedule: 'Every Sunday at 9:00 AM ET',
  };

  // 1. Most recent gitleaks JSON in /tmp
  try {
    const tmpFiles = await fs.readdir('/tmp');
    const reports  = tmpFiles
      .filter(f => f.startsWith('gitleaks-report-') && f.endsWith('.json'))
      .sort().reverse();
    if (reports.length > 0) {
      const raw   = JSON.parse(await fs.readFile(path.join('/tmp', reports[0]), 'utf-8'));
      const dateM = reports[0].match(/(\d{4}-\d{2}-\d{2})/);
      if (dateM) out.lastScan = dateM[1];
      out.totalFindings = raw.length;
      const real = raw.filter(f => !KNOWN_FP_RULES.has(f.RuleID) && !KNOWN_FP_SECRETS.has(f.Secret));
      out.falsePositives = raw.length - real.length;
      out.realFindings   = real.length;
      const byRule = {};
      for (const f of real) (byRule[f.RuleID] = byRule[f.RuleID] || []).push(f);
      const defaultRuleMeta = {
        'slack-webhook-url': {
          label: 'Slack Webhook URL', severity: 'high',
          remediation: 'Rotate the incoming webhook and store the new URL in your password manager. Never paste it into vault files.',
        },
        'generic-api-key': {
          label: 'Generic API Key', severity: 'medium',
          remediation: 'Verify the value. If it is a public analytics embed, add it to the instance suppression list. If it is a real secret, rotate it and move it to your password manager.',
        },
        'private-key': { label: 'Private Key', severity: 'high',
          remediation: 'Rotate immediately and remove from repo history.' },
      };
      const RULE_META = Object.assign({}, defaultRuleMeta, (instanceConfig.readInstanceConfig().securityRuleMeta || {}));

      out.findings = Object.entries(byRule).map(([ruleId, items]) => {
        const meta = RULE_META[ruleId] || {};
        const uniqueFiles = [...new Set(items.map(i => i.File))];
        return {
          ruleId, label: meta.label || ruleId,
          severity:    meta.severity || 'medium',
          count:       items.length, fileCount: uniqueFiles.length,
          files:       uniqueFiles.slice(0, 3),
          firstDate:   items[0]?.Date?.slice(0, 10),
          firstCommit: items[0]?.Commit?.slice(0, 8),
          author:      items[0]?.Author,
          remediation: meta.remediation || 'Review and rotate if sensitive.',
          status: 'open',
        };
      }).sort((a, b) => ({ high:0, medium:1, low:2 }[a.severity]||2) - ({ high:0, medium:1, low:2 }[b.severity]||2));
    }
  } catch (e) { console.warn('Security summary: gitleaks parse failed:', e.message); }

  // 2. Commit count
  try {
    const { execSync } = require('child_process');
    out.commitCount = parseInt(execSync('git rev-list --count --all HEAD', { cwd: VAULT_PATH, timeout: 5000 }).toString().trim(), 10) || null;
  } catch {}

  // 3. Vault files
  if (vaultReader) {
    try {
      const txt = await vaultReader.getFile('08 - QA-and-Monitoring/Security/Security-Audit-Log.md');
      out.auditLog = txt;
      const sections = txt.split(/\n(?=## \d{4}-\d{2}-\d{2})/);
      out.auditHistory = sections.map(s => {
        const hdr   = s.match(/^## (\d{4}-\d{2}-\d{2}) — (.+)/);
        if (!hdr) return null;
        const totalM = s.match(/Total findings[:\s]+(\d+)/i);
        const realM  = s.match(/Real findings[:\s]+(\d+)/i) || s.match(/(\d+) real\b/i);
        const fpM    = s.match(/FP suppressed[:\s]+(\d+)/i) || s.match(/false positive[s]?[:\s]+(\d+)/i);
        const commM  = s.match(/([\d,]+) commits/i);
        return {
          date: hdr[1], label: hdr[2].trim().slice(0, 60),
          total:   totalM ? parseInt(totalM[1])                   : null,
          real:    realM  ? parseInt(realM[1])                    : null,
          fps:     fpM    ? parseInt(fpM[1])                      : null,
          commits: commM  ? commM[1]                              : null,
        };
      }).filter(Boolean).reverse();
    } catch {}
    try { out.policy = await vaultReader.getFile('SECURITY.md'); } catch {}
  }

  res.json(out);
});

// POST /api/security/scan — trigger a fresh gitleaks scan (~5s)
app.post('/api/security/scan', dashboardRateLimit, async (req, res) => {
  const gitleaksBin = path.join(process.env.HOME, '.local', 'bin', 'gitleaks');
  try { await fs.access(gitleaksBin); } catch {
    return res.status(503).json({ error: 'gitleaks binary not found', hint: gitleaksBin });
  }
  const today      = new Date().toISOString().slice(0, 10);
  const reportPath = `/tmp/gitleaks-report-${today}.json`;
  const { execFile } = require('child_process');
  try {
    await new Promise((resolve, reject) =>
      execFile(gitleaksBin, [
        'detect', '--source', VAULT_PATH,
        '--log-opts', '--all',
        '--report-format', 'json',
        '--report-path', reportPath,
      ], { timeout: 90000 },
      (err, stdout, stderr) => {
        if (err && err.code !== 1) return reject(err); // code 1 = leaks found, not an error
        resolve();
      })
    );
    res.json({ ok: true, reportPath, scanDate: today });
  } catch (err) {
    console.error('Security scan failed:', err.message);
    res.status(500).json({ error: 'Scan failed', details: err.message });
  }
});

// ---------------------------------------------------------------------------
// GET /api/swarm/summary — slim swarm snapshot for Reactor + /swarm screens
// Full board / heartbeats: GET /api/swarm/taskboard and /api/swarm/heartbeats
// ---------------------------------------------------------------------------
const {
  buildSummaryPayload,
  paginate: paginateSwarm,
  slimTaskBoardEndpoint,
} = require('./lib/swarmSummary');
const { createSwarmMonitorCache, monitorStamp } = require('./lib/swarmMonitorCache');
const routineConfig = require('./lib/routineConfig');
const { sendMonitorJson, latencySnapshot } = require('./lib/monitorHttp');

// Shared snapshot for summary, cadence, taskboard, routine-health and
// flag-ledger. Soft TTL 45 s starts a background rebuild. Callers keep the
// previous snapshot while that rebuild runs. Data stays at most 60 s stale.
// The stamp ignores Brain writes the monitor does not read.
const monitorCache = createSwarmMonitorCache({
  ttlMs: 45 * 1000,
  maxStaleMs: 60 * 1000,
  getStamp: () => monitorStamp(brainStore),
});

async function loadSwarmBoardAndAgents() {
  let taskBoard = { inbox:[], inProgress:[], blocked:[], done:[], parked:[], standing:{ scheduled:[], active:[], inactive:[] }, stats:{} };
  let agents = [];
  if (vaultReader) {
    try { taskBoard = await vaultReader.getTaskBoard(); }
    catch (e) { console.warn('[swarm/summary] task board: ' + e.message); }
    try { agents = await vaultReader.getAgentRegistry(); }
    catch (e) { console.warn('[swarm/summary] agents: ' + e.message); }
  }
  const now = Date.now();
  flagTaskBoardStuck(taskBoard, now);
  return { taskBoard, agents };
}

async function loadSwarmHeartbeatsHeatmapAlerts() {
  let heartbeats = [], heatmap = { days:[], agents:[] }, alerts = [];
  if (vaultReader) {
    [heartbeats, heatmap, alerts] = await Promise.all([
      vaultReader.getHeartbeats({ limit: 200 }).catch(() => []),
      vaultReader.getActivityHeatmap().catch(() => ({ days:[], agents:[] })),
      vaultReader.getAlerts().catch(() => []),
    ]);
  }
  const lastHeartbeat = {};
  for (const hb of heartbeats) {
    const key = hb.subAgent ? `${hb.machine}/${hb.subAgent}` : hb.machine;
    if (!lastHeartbeat[key] || (hb.date || '') > (lastHeartbeat[key].date || ''))
      lastHeartbeat[key] = hb;
  }
  return { heartbeats, heatmap, alerts, lastHeartbeat };
}

async function computeMonitorSnapshot() {
  const [{ taskBoard, agents }, hbPack] = await Promise.all([
    loadSwarmBoardAndAgents(),
    loadSwarmHeartbeatsHeatmapAlerts(),
  ]);
  const brainStats = brainStore ? brainStore.stats() : null;
  const brainActivity = brainStore ? brainStore.getAgentActivitySummary() : [];

  let cadence = null;
  let standingAvailable = true;
  let pausesAvailable = true;
  if (vaultReader) {
    const [registryText, heartbeatEntries, heartbeatContents] = await Promise.all([
      vaultReader.getAgentRegistryText().catch(() => ''),
      vaultReader.listHeartbeatEntries().catch(() => []),
      vaultReader.listHeartbeatContents().catch(() => null),
    ]);
    let standing = [];
    try {
      const st = taskBoard.standing || {};
      standing = [...(st.scheduled || []), ...(st.active || []), ...(st.inactive || [])].map(t => ({
        taskId: t.taskId, cadence: t.cadence, heartbeatJob: t.heartbeatJob,
        standingStatus: t.standingStatus, agent: t.agent, title: t.title, pauseMark: !!t.pauseMark,
      }));
    } catch (e) {
      standingAvailable = false;
      console.warn('[cadence] task board unavailable, using heartbeat intervals only: ' + e.message);
    }
    let routinePausesText = '';
    try {
      routinePausesText = await vaultReader.getFile('03 - Agents/Coordination/Routine Pauses.md');
    } catch (e) {
      pausesAvailable = false;
      if (e.code !== 'ENOENT') console.warn('[cadence] routine pauses unavailable: ' + e.message);
    }
    let routineAliasesText = '';
    let quietStopsText = '';
    try { routineAliasesText = await vaultReader.getFile(routineConfig.ALIASES_PATH); }
    catch (e) { if (e.code !== 'ENOENT') console.warn('[routine-health] aliases unavailable: ' + e.message); }
    try { quietStopsText = await vaultReader.getFile(routineConfig.QUIET_STOPS_PATH); }
    catch (e) { if (e.code !== 'ENOENT') console.warn('[routine-health] quiet stops unavailable: ' + e.message); }
    const rules = (instanceConfig.readInstanceConfig() || {}).heartbeatKeyRules || [];
    cadence = cadenceLib.buildCadence({
      registry: agents, registryText, heartbeats: heartbeatEntries, standing, routinePausesText, contents: heartbeatContents,
      routineAliasesText, quietStopsText,
      retiredPolicy: alertPolicyLib.loadRetiredPolicy(),
      deriveKeys: reg => deriveHeartbeatKeys(reg, rules),
      matchRetired: alertPolicyLib.matchRetired,
      now: Date.now(),
    });
    cadence.standingAvailable = standingAvailable;
    cadence.pausesAvailable = pausesAvailable;

    const routineHealth = routineHealthLib.buildRoutineHealth({
      cadence, heartbeats: heartbeatEntries, contents: heartbeatContents, registry: agents,
      deriveKeys: reg => deriveHeartbeatKeys(reg, rules),
      routineAliasesText,
      now: Date.now(),
    });
    return {
      taskBoard, agents, heartbeatEntries, heartbeatContents,
      heatmap: hbPack.heatmap, alerts: hbPack.alerts, lastHeartbeat: hbPack.lastHeartbeat,
      heartbeats: hbPack.heartbeats, brainStats, brainActivity, cadence, routineHealth,
    };
  }
  return {
    taskBoard, agents, heartbeatEntries: [], heartbeatContents: null,
    heatmap: hbPack.heatmap, alerts: hbPack.alerts, lastHeartbeat: hbPack.lastHeartbeat,
    heartbeats: hbPack.heartbeats, brainStats, brainActivity, cadence: null, routineHealth: null,
  };
}

async function getMonitorSnapshot() {
  return monitorCache.get(computeMonitorSnapshot);
}

app.get('/api/swarm/summary', async (req, res) => {
  const startedAt = Date.now();
  try {
    const snap = await getMonitorSnapshot();
    const detail = String(req.query.detail || '') === '1';
    sendMonitorJson(req, res, buildSummaryPayload({
      taskBoard: snap.taskBoard, agents: snap.agents, heatmap: snap.heatmap, alerts: snap.alerts,
      lastHeartbeat: snap.lastHeartbeat, brainStats: snap.brainStats, brainActivity: snap.brainActivity,
    }, { detail }), { startedAt, endpoint: 'summary', cacheControl: 'private, no-cache' });
  } catch (err) {
    console.error('[swarm/summary] error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// GET /api/swarm/taskboard?column=&cursor=&limit=&detail= : full board, paginated (read-only)
app.get('/api/swarm/taskboard', async (req, res) => {
  const startedAt = Date.now();
  try {
    const snap = await getMonitorSnapshot();
    const detail = String(req.query.detail || '') === '1';
    const taskBoard = slimTaskBoardEndpoint(snap.taskBoard, { detail });
    const column = String(req.query.column || '').trim();
    const cursor = Number(req.query.cursor || 0);
    const limit = Number(req.query.limit || 50);
    if (column) {
      const items = taskBoard[column];
      if (!Array.isArray(items)) {
        return res.status(400).json({ error: 'Unknown column', column });
      }
      return sendMonitorJson(req, res, { column, ...paginateSwarm(items, { cursor, limit }) }, {
        startedAt, endpoint: 'taskboard', cacheControl: 'private, no-cache',
      });
    }
    sendMonitorJson(req, res, {
      stats: taskBoard.stats || {},
      source: taskBoard.source,
      standing: taskBoard.standing,
      columns: {
        inbox: paginateSwarm(taskBoard.inbox || [], { cursor, limit }),
        inProgress: paginateSwarm(taskBoard.inProgress || [], { cursor, limit }),
        blocked: paginateSwarm(taskBoard.blocked || [], { cursor, limit }),
        parked: paginateSwarm(taskBoard.parked || [], { cursor, limit }),
        done: paginateSwarm(taskBoard.done || [], { cursor, limit }),
      },
      notes: paginateSwarm(taskBoard.notes || [], { cursor, limit }),
      detail,
    }, { startedAt, endpoint: 'taskboard', cacheControl: 'private, no-cache' });
  } catch (err) {
    console.error('[swarm/taskboard] error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// GET /api/swarm/heartbeats?cursor=&limit= — full heartbeat list, paginated (read-only)
app.get('/api/swarm/heartbeats', async (req, res) => {
  try {
    const snap = await getMonitorSnapshot();
    const heartbeats = snap ? snap.heartbeats : [];
    const lastHeartbeat = snap ? snap.lastHeartbeat : {};
    const cursor = Number(req.query.cursor || 0);
    const limit = Number(req.query.limit || 50);
    res.json({ lastHeartbeat, ...paginateSwarm(heartbeats, { cursor, limit }) });
  } catch (err) {
    console.error('[swarm/heartbeats] error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// GET /api/security/swarm-posture — live AI swarm security posture checks
// ---------------------------------------------------------------------------
// GET /api/swarm/cadence — expected cadence and silence state per recurring job
// Read-only. Derived from heartbeats, the Agent Registry, Task Board standing
// rows and Routine Pauses.md; see lib/cadence.js for the rules. Shared 45 s
// snapshot. No secrets.
// ---------------------------------------------------------------------------
async function computeCadence() {
  const snap = await getMonitorSnapshot();
  return snap ? snap.cadence : null;
}

app.get('/api/swarm/cadence', async (req, res) => {
  const startedAt = Date.now();
  try {
    const data = await computeCadence();
    if (!data) return res.status(503).json({ error: 'Brain not available' });
    const want = String(req.query.agent || '').trim().toLowerCase().slice(0, 80);
    const detail = String(req.query.detail || '') === '1';
    let out = data;
    if (want) {
      const agents = data.agents.filter(a => a.name.toLowerCase() === want);
      const flags = data.flags.filter(f => f.agent.toLowerCase() === want);
      const paused = (data.paused || []).filter(p => p.agent.toLowerCase() === want);
      out = Object.assign({}, data, { agents, flags, paused, filteredTo: want });
    }
    // Default diet: slim rows, no evidence. Agent pages and ?detail=1 get the full build.
    if (!detail) out = cadenceLib.slimCadencePayload(out);
    else out = Object.assign({}, out, { detail: true });
    sendMonitorJson(req, res, out, { startedAt, endpoint: 'cadence', cacheControl: 'private, no-cache' });
  } catch (err) {
    console.error('[swarm/cadence] error:', err.message);
    res.status(500).json({ error: 'Cadence could not be computed' });
  }
});

// ---------------------------------------------------------------------------
// GET /api/swarm/routine-health: latest run outcome per routine, per agent
// (ok, failed, skipped, no heartbeat, stuck, paused) with consecutive failure/skip counts.
// Read-only. Slim by design: a separate endpoint so /api/swarm/cadence keeps
// its payload size and latency. Shared 45 s snapshot. Notes are redacted and
// heartbeat bodies are never returned. TASK-20261221-006.
// ---------------------------------------------------------------------------
async function computeRoutineHealth() {
  const snap = await getMonitorSnapshot();
  return snap ? snap.routineHealth : null;
}

app.get('/api/swarm/routine-health', async (req, res) => {
  const startedAt = Date.now();
  try {
    const data = await computeRoutineHealth();
    if (!data) return res.status(503).json({ error: 'Brain not available' });
    const want = String(req.query.agent || '').trim().toLowerCase().slice(0, 80);
    let out = data;
    if (want) {
      const agents = data.agents.filter(a => a.name.toLowerCase() === want);
      const flagged = data.flagged.filter(f => f.agent.toLowerCase() === want);
      out = Object.assign({}, data, {
        agents,
        flagged,
        summary: routineHealthLib.summarize(agents, flagged),
        filteredTo: want,
      });
    }
    sendMonitorJson(req, res, out, { startedAt, endpoint: 'routine-health', cacheControl: 'private, no-store' });
  } catch (err) {
    console.error('[swarm/routine-health] error:', err.message);
    res.status(500).json({ error: 'Routine health could not be computed' });
  }
});

// ---------------------------------------------------------------------------
// False-alarm ledger by monitor (TASK-20261226-009, OverClaw Day 18).
// Observes the three live monitors (heartbeat alerts, routine health, Task Board
// stuck) and records flags going forward in brain.db. No backfill.
// ---------------------------------------------------------------------------
const flagLedger = require('./lib/flagLedger');
const FLAG_LEDGER_INTERVAL_MS = 5 * 60 * 1000;
let flagLedgerDb = null;
let flagLedgerLastObserve = 0;
let flagLedgerPending = null;

function flagLedgerHandle() {
  if (flagLedgerDb) return flagLedgerDb;
  if (!brainStore || !brainStore.db) return null;
  flagLedger.ensureSchema(brainStore.db);
  flagLedgerDb = brainStore.db;
  return flagLedgerDb;
}

function parseFmSafe(content) {
  try { return (vaultReader && vaultReader._parseFrontmatter(content)) || {}; } catch { return {}; }
}

async function buildFlagLedgerSnapshot(now) {
  const snap = { errors: {} };
  let monitor = null;
  try { monitor = await getMonitorSnapshot(); } catch (err) { monitor = null; }
  // 1. Heartbeat alerts
  try {
    if (!vaultReader) throw new Error('vault unavailable');
    const alerts = (monitor && monitor.alerts) || await vaultReader.getAlerts({ nowMs: now });
    const listed = new Map();
    const active = [];
    for (const a of alerts || []) {
      const key = flagLedger.heartbeatKey(a.relPath || a.docPath || a.filename);
      if (!key) continue;
      if (!listed.has(key) || (listed.get(key).isResolved && !a.isResolved)) listed.set(key, a);
      if (!a.isResolved) {
        const who = a.subAgent ? a.machine + '/' + a.subAgent : (a.machine || '');
        active.push({ key, item: (who ? who + ': ' : '') + (a.type || a.filename || key) + (a.alertDetail ? ' (' + a.alertDetail + ')' : '') });
      }
    }
    snap.heartbeat = { active, listed };
  } catch (err) {
    snap.errors.heartbeat_alerts = err.message;
  }
  // 2. Routine health
  try {
    const rh = (monitor && monitor.routineHealth) || await computeRoutineHealth();
    if (!rh) throw new Error('routine health unavailable');
    const rows = new Map();
    for (const a of rh.agents || []) for (const r of a.routines || []) {
      const key = flagLedger.routineKey(r.agent, r.job);
      rows.set(key, r);
      for (const alias of r.aliases || []) {
        const aliasKey = flagLedger.routineKey(r.agent, alias);
        if (!rows.has(aliasKey)) rows.set(aliasKey, Object.assign({}, r, { aliasMerged: true, flagged: false }));
      }
    }
    const flagged = (rh.flagged || []).map(r => ({
      key: flagLedger.routineKey(r.agent, r.job),
      item: r.agent + ': ' + r.job + ' (' + String(r.outcome || '').replace(/_/g, ' ') + ')',
    }));
    snap.routine = { flagged, rows };
  } catch (err) {
    snap.errors.routine_health = err.message;
  }
  // 3. Task Board stuck
  try {
    if (!vaultReader) throw new Error('vault unavailable');
    const board = (monitor && monitor.taskBoard) || await vaultReader.getTaskBoard();
    if (!board || board.source == null) throw new Error('task board unavailable');
    flagTaskBoardStuck(board, now);
    const byId = new Map();
    for (const id of board.standingSectionIds || []) {
      if (!byId.has(id)) byId.set(id, { column: 'standing', task: null });
    }
    for (const bucket of ['scheduled', 'active', 'inactive']) {
      for (const t of (board.standing && board.standing[bucket]) || []) {
        if (t && t.taskId && !byId.has(String(t.taskId).toUpperCase())) byId.set(String(t.taskId).toUpperCase(), { column: 'standing', task: t });
      }
    }
    for (const column of ['inbox', 'inProgress', 'parked', 'blocked', 'done']) {
      for (const t of board[column] || []) {
        if (!t || !t.taskId) continue;
        const id = String(t.taskId).toUpperCase();
        if (!byId.has(id) || column === 'done') byId.set(id, { column, task: t });
      }
    }
    const stuck = (board.inProgress || []).filter(t => t && t.isStuck === true && t.taskId).map(t => ({
      key: String(t.taskId).toUpperCase(),
      item: t.taskId + (t.title ? ': ' + String(t.title).replace(/\*\*/g, '') : '') + (t.stuckClass ? ' (' + t.stuckClass + ')' : ''),
    }));
    snap.tasks = { stuck, byId };
  } catch (err) {
    snap.errors.task_board_stuck = err.message;
  }
  return snap;
}

/** For open heartbeat flags not raised now, look up the file (original or HANDLED) to see why. */
async function heartbeatFileEvidence(db, snap) {
  const files = new Map();
  if (!snap.heartbeat || !vaultReader) return files;
  const open = db.prepare("SELECT item_key FROM flag_ledger WHERE source = 'heartbeat_alerts' AND cleared_at IS NULL").all();
  const activeKeys = new Set(snap.heartbeat.active.map(f => f.key));
  const missing = open.map(r => r.item_key).filter(k => !activeKeys.has(k));
  if (!missing.length) return files;
  let entries = [];
  try { entries = await vaultReader.listHeartbeatEntries(); } catch { return files; }
  for (const key of missing) {
    const matches = entries.filter(e => flagLedger.heartbeatKey(e.relPath) === key);
    if (!matches.length) { files.set(key, { exists: false }); continue; }
    const handled = matches.find(e => e.isHandled);
    const pick = handled || matches[0];
    let fm = {};
    let content = '';
    try { content = await vaultReader._readEntry(pick); fm = parseFmSafe(content); } catch {}
    files.set(key, { exists: true, handled: !!handled, fm, content });
  }
  return files;
}

async function observeFlagLedger(opts = {}) {
  const db = flagLedgerHandle();
  if (!db) return null;
  const now = Date.now();
  if (!opts.force && now - flagLedgerLastObserve < 60 * 1000) return null;
  if (flagLedgerPending) return flagLedgerPending;
  flagLedgerPending = (async () => {
    try {
      const snap = await buildFlagLedgerSnapshot(Date.now());
      snap.heartbeatFiles = await heartbeatFileEvidence(db, snap);
      const res = flagLedger.observe(db, snap, Date.now());
      try {
        let classText = '';
        if (vaultReader) {
          try { classText = await vaultReader.getFile(routineConfig.FLAG_LEDGER_PATH); }
          catch (e) { if (e.code !== 'ENOENT') console.warn('[flag-ledger] classifications unavailable: ' + e.message); }
        }
        flagLedger.applyBrainClassifications(db, routineConfig.parseFlagClassifications(classText), Date.now());
      } catch (err) {
        console.warn('[flag-ledger] brain classifications skipped: ' + err.message);
      }
      flagLedgerLastObserve = Date.now();
      return { result: res, errors: snap.errors };
    } finally {
      flagLedgerPending = null;
    }
  })();
  return flagLedgerPending;
}

function startFlagLedger() {
  if (!flagLedgerHandle()) return;
  const tick = () => observeFlagLedger({ force: true }).catch(err => console.warn('[flag-ledger] observe failed: ' + err.message));
  setTimeout(tick, 20 * 1000).unref();
  setInterval(tick, FLAG_LEDGER_INTERVAL_MS).unref();
}

// GET /api/swarm/flag-ledger: per-source 7- and 30-day counts plus recent ledger rows. Read-only.
app.get('/api/swarm/flag-ledger', async (req, res) => {
  const startedAt = Date.now();
  try {
    const db = flagLedgerHandle();
    if (!db) return res.status(503).json({ error: 'Ledger storage not available' });
    try { await observeFlagLedger(); } catch (err) { console.warn('[flag-ledger] observe failed: ' + err.message); }
    const out = flagLedger.summarize(db, Date.now(), { limit: req.query.limit });
    const role = req.authUser && req.authUser.role;
    out.canClassify = !demo && (role === 'admin' || role === 'editor');
    out.demo = !!demo;
    if (demo) out.note = 'Demo data: this ledger only records flags seen in the sample data while this demo process runs. ' + out.note;
    sendMonitorJson(req, res, out, { startedAt, endpoint: 'flag-ledger', cacheControl: 'private, no-store', attachLatency: true });
  } catch (err) {
    console.error('[flag-ledger] error:', err.message);
    res.status(500).json({ error: 'Flag ledger could not be read' });
  }
});

// POST /api/swarm/flag-ledger/:id/classify { outcome: real|false|unclassified, reason? }
// Session writers only (viewers are refused by the login gate). JSON only, and a
// cross-site Origin is refused, on top of the SameSite=Lax session cookie.
app.post('/api/swarm/flag-ledger/:id/classify', (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    if (req.authVia !== 'session' || !req.authUser || !['admin', 'editor'].includes(req.authUser.role)) {
      return res.status(403).json({ error: 'Only a signed-in admin or editor can classify flags' });
    }
    if (!req.is('application/json')) return res.status(415).json({ error: 'Send application/json' });
    const origin = req.headers.origin;
    if (origin) {
      let host = null;
      try { host = new URL(origin).host; } catch {}
      if (!host || host !== req.headers.host) return res.status(403).json({ error: 'Cross-site request refused' });
    }
    if (req.headers['sec-fetch-site'] && !['same-origin', 'none'].includes(String(req.headers['sec-fetch-site']))) {
      return res.status(403).json({ error: 'Cross-site request refused' });
    }
    const db = flagLedgerHandle();
    if (!db) return res.status(503).json({ error: 'Ledger storage not available' });
    const body = req.body || {};
    const r = flagLedger.classify(db, req.params.id, String(body.outcome || ''), req.authUser.username, Date.now(), body.reason);
    if (!r.ok) return res.status(r.status).json({ error: r.error });
    res.json({ ok: true });
  } catch (err) {
    console.error('[flag-ledger] classify error:', err.message);
    res.status(500).json({ error: 'Flag could not be classified' });
  }
});

app.get('/api/security/swarm-posture', async (req, res) => {
  const { execSync } = require('child_process');
  const HOME = process.env.HOME;
  const safe      = (fn, fb = null) => { try { return fn(); } catch { return fb; } };
  const safeAsync = async (fn, fb = null) => { try { return await fn(); } catch { return fb; } };

  // ── SECRETS & CREDENTIALS ──────────────────────────────────────────────────
  const bwKeyPath = path.join(HOME, '.config/bitwarden/master.key');
  const bwKeyStat = await safeAsync(() => fs.stat(bwKeyPath));
  const bwKeyMode = bwKeyStat ? (bwKeyStat.mode & 0o777).toString(8).padStart(3, '0') : null;

  const rotationPolicyExists = vaultReader
    ? await safeAsync(async () => { await vaultReader.getFile('08 - QA-and-Monitoring/Security/Credential-Rotation-Policy.md'); return true; }, false)
    : null;

  // ── NETWORK EXPOSURE ───────────────────────────────────────────────────────
  const ssOut       = safe(() => execSync('ss -tlnp 2>/dev/null', { timeout: 4000 }).toString(), '');
  const gwPortLines = ssOut.split('\n').filter(l => l.includes('18789') || l.includes('8355'));
  // OpenClaw (18789) exposure — flag if listening on 0.0.0.0 (should be localhost-only)
  const openclawExposed   = gwPortLines.filter(l => l.includes('18789')).some(l => /\b0\.0\.0\.0:/.test(l));
  // OverClaw (8355) — 0.0.0.0 binding is intentional (LAN access per design decision 2026-09-02)
  const overclawLanAccess = gwPortLines.filter(l => l.includes('8355')).some(l => /\b0\.0\.0\.0:/.test(l));
  const gatewayExposed    = openclawExposed; // LAN-intentional OverClaw binding does not count as exposed

  const tailscaleActive = safe(() =>
    execSync('systemctl is-active tailscaled 2>/dev/null', { timeout: 3000 }).toString().trim() === 'active', false);
  const tailscaleIP = safe(() =>
    execSync('tailscale ip --4 2>/dev/null', { timeout: 3000 }).toString().trim() || null, null);

  // ── HOST HARDENING ─────────────────────────────────────────────────────────
  const sshConf = await safeAsync(() => fs.readFile('/etc/ssh/sshd_config', 'utf-8'), '');
  const sshPasswordAuth = !sshConf ? 'unknown'
    : /^\s*PasswordAuthentication\s+yes\b/im.test(sshConf) ? 'enabled'
    : /^\s*PasswordAuthentication\s+no\b/im.test(sshConf)  ? 'disabled'
    : 'unknown';
  const sshRootLogin = !sshConf ? 'unknown'
    : /^\s*PermitRootLogin\s+no\b/im.test(sshConf)               ? 'no'
    : /^\s*PermitRootLogin\s+prohibit-password\b/im.test(sshConf) ? 'prohibit-password'
    : /^\s*PermitRootLogin\s+yes\b/im.test(sshConf)              ? 'yes'
    : 'default';

  const ufwConf   = await safeAsync(() => fs.readFile('/etc/ufw/ufw.conf', 'utf-8'), '');
  const ufwActive = ufwConf
    ? /^\s*ENABLED\s*=\s*yes\b/im.test(ufwConf)
    : safe(() => execSync('systemctl is-active ufw 2>/dev/null', { timeout: 3000 }).toString().trim() === 'active', null);

  const updatesStr    = safe(() => execSync('apt list --upgradable 2>/dev/null | tail -n +2 | wc -l', { timeout: 8000 }).toString().trim(), null);
  const pendingUpdates = updatesStr !== null ? parseInt(updatesStr, 10) : null;

  // ── AUDIT TRAIL ────────────────────────────────────────────────────────────
  const hbStatePath    = path.join(HOME, '.openclaw/workspace/memory/heartbeat-state.json');
  const heartbeatState = await safeAsync(async () => JSON.parse(await fs.readFile(hbStatePath, 'utf-8')), null);

  const overclawLogsDir  = instanceConfig.readInstanceConfig().overclawLogsDir || path.join(__dirname, 'logs');
  const overclawLogCount = await safeAsync(async () => (await fs.readdir(overclawLogsDir)).length, null);

  // ── PROMPT INJECTION ───────────────────────────────────────────────────────
  const vaultRoot = path.resolve((ocConfig.brainPath || process.env.VAULT_PATH || '').replace(/^~/, HOME || '') || path.join(HOME || '', 'my-vault'));
  const promptPaths = instanceConfig.readInstanceConfig().promptCheckPaths || {};
  const promptExists = {};
  for (const [name, rel] of Object.entries(promptPaths)) {
    const abs = path.isAbsolute(rel) ? rel : path.join(vaultRoot, rel);
    promptExists[name] = await safeAsync(async () => { await fs.access(abs); return true; }, false);
  }
  const billPromptExists = !!promptExists.bill;
  const lexPromptExists  = !!promptExists.lex;

  // ── AGENT OVER-PRIVILEGE ───────────────────────────────────────────────────
  const accessPolicyExists = vaultReader
    ? await safeAsync(async () => { await vaultReader.getFile('03 - Agents/Coordination/Agent-Access-Policy.md'); return true; }, false)
    : null;

  const sshKeyFiles = await safeAsync(() => fs.readdir(path.join(HOME, '.ssh')), []);
  const deployKeys  = (sshKeyFiles || []).filter(f => /^(deploy_|id_deploy)/.test(f));

  res.json({
    generatedAt: new Date().toISOString(),
    credentials: {
      bwKeyExists:          !!bwKeyStat,
      bwKeyMode,
      bwKeySecure:          bwKeyMode === '600',
      rotationPolicyExists: rotationPolicyExists === null ? null : !!rotationPolicyExists,
      sharedPatRisk:        true,
    },
    network: {
      tailscaleActive,
      tailscaleIP,
      gatewayExposed,        // true only if OpenClaw (18789) binds 0.0.0.0
      openclawExposed,       // OpenClaw gateway 0.0.0.0 binding check
      overclawLanAccess,     // OverClaw 0.0.0.0 binding — intentional LAN design
      overclawLanIntentional: true,
      portLines: gwPortLines.slice(0, 6),
    },
    hostHardening: {
      sshPasswordAuth,
      sshRootLogin,
      ufwActive,
      pendingUpdates,
    },
    auditTrail: {
      heartbeatActive:        !!heartbeatState,
      heartbeatLastEmail:     heartbeatState?.lastChecks?.email ?? null,
      gitleaksScheduleActive: true,
      overclawLogCount,
    },
    promptInjection: {
      openclawGuard:    true,
      billGuard:        false,
      lexGuard:         false,
      billPromptExists,
      lexPromptExists,
    },
    agentPrivilege: {
      accessPolicyExists,
      sharedPatInUse:  true,
      deployKeysCount: deployKeys.length,
      deployKeyNames:  deployKeys,
    },
  });
});

// ---------------------------------------------------------------------------
// Vault path → OverClaw feature route mapper
// ---------------------------------------------------------------------------
function mapVaultPathToOverclaw(relPath) {
  const p = relPath.replace(/\\/g, '/');
  if (/Task Board/i.test(p))                             return '/task-board';
  if (/03 - Agents\/Agent Registry/i.test(p))            return '/agents';
  if (/03 - Agents\/Coordination/i.test(p))              return '/task-board';
  if (/03 - Agents\/Notifications/i.test(p))             return '/agents';
  if (/03 - Agents\//i.test(p))                          return '/agents';
  if (/08 - QA-and-Monitoring\/Heartbeats/i.test(p))     return '/activity';
  if (/08 - QA-and-Monitoring/i.test(p))                 return '/activity';
  if (/06 - Loops/i.test(p))                             return '/scheduled-tasks';
  if (/02 - Projects/i.test(p))                          return '/task-board';
  return `/vault/doc?path=${encodeURIComponent(p)}`;
}

// Global brain search page
app.get('/search', (req, res) => res.redirect('/brain?q=' + (req.query.q || '')));


app.get('/api/vault/search', async (req, res) => {
  const query = (req.query.q || '').trim();
  if (!query || query.length < 2) {
    return res.json({ results: [], query, total: 0 });
  }

  const SKIP_DIRS = new Set(['.git', '.obsidian', 'node_modules', '.trash', '_Archive', '.DS_Store']);
  const results = [];
  const lowerQuery = query.toLowerCase();

  async function walkDir(dir) {
    let entries;
    try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (entry.name.startsWith('.') || SKIP_DIRS.has(entry.name)) continue;
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walkDir(fullPath);
      } else if (entry.isFile() && entry.name.endsWith('.md')) {
        try {
          const content = await fs.readFile(fullPath, 'utf-8');
          const lines = content.split('\n');
          const matchingLines = [];
          lines.forEach((line, idx) => {
            if (line.toLowerCase().includes(lowerQuery)) {
              matchingLines.push({ lineNo: idx + 1, text: line.trim().slice(0, 220) });
            }
          });
          if (matchingLines.length > 0) {
            const relPath = path.relative(VAULT_PATH, fullPath).replace(/\\/g, '/');
            results.push({
              path: relPath,
              title: path.basename(fullPath, '.md'),
              folder: path.dirname(relPath),
              snippets: matchingLines.slice(0, 4),
              totalMatches: matchingLines.length,
              overclawLink: mapVaultPathToOverclaw(relPath),
              docLink: `/vault/doc?path=${encodeURIComponent(relPath)}`,
            });
          }
        } catch { /* skip unreadable */ }
      }
    }
  }

  try {
    await walkDir(VAULT_PATH);
    results.sort((a, b) => b.totalMatches - a.totalMatches);
    res.json({ results: results.slice(0, 60), query, total: results.length });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---------------------------------------------------------------------------
// GAP ATLAS — blind-spot map for the swarm
// ---------------------------------------------------------------------------
const ATLAS_JSON_PATH  = path.join(VAULT_PATH, '08 - QA-and-Monitoring', 'ATLAS', 'atlas.json');
const ATLAS_GAPS_DIR   = path.join(VAULT_PATH, '08 - QA-and-Monitoring', 'ATLAS', 'gaps');

async function readAtlasFile() {
  try {
    const text = await fs.readFile(ATLAS_JSON_PATH, 'utf-8');
    return JSON.parse(text);
  } catch (err) {
    if (err.code === 'ENOENT') return { version: 1, updated: null, description: '', regions: [], gaps: [] };
    throw err;
  }
}

async function writeAtlasFile(atlas) {
  await fs.mkdir(path.dirname(ATLAS_JSON_PATH), { recursive: true });
  await fs.writeFile(ATLAS_JSON_PATH, JSON.stringify(atlas, null, 2), 'utf-8');
}

app.get('/gap-atlas', (req, res) => {
  res.render('gap-atlas', {
    title: 'GAP ATLAS — OverClaw',
    currentPath: '/gap-atlas',
  });
});

app.get('/api/gap/atlas', async (req, res) => {
  try {
    const atlas = await readAtlasFile();
    res.json({ ok: true, atlas, lastSyncAt: vaultReader ? vaultReader.lastSyncAt : null });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/api/gap/record', dashboardRateLimit, async (req, res) => {
  const { region, agent, taskId, title, note } = req.body || {};
  if (!region || !title) {
    return res.status(400).json({ ok: false, error: 'region and title are required' });
  }
  try {
    const atlas = await readAtlasFile();
    const today       = new Date().toISOString().slice(0, 10);
    const compact     = today.replace(/-/g, '');
    const todayCount  = (atlas.gaps || []).filter(g => g.id && g.id.startsWith(`GAP-${compact}`)).length;
    const seq         = String(todayCount + 1).padStart(3, '0');
    const id          = `GAP-${compact}-${seq}`;

    const gap = {
      id,
      date:   today,
      taskId: taskId || null,
      region,
      agent:  agent || instanceConfig.readInstanceConfig().primaryAgentKey || 'agent',
      title,
      note:   note || '',
    };
    if (!Array.isArray(atlas.gaps)) atlas.gaps = [];
    atlas.gaps.push(gap);
    atlas.updated = today;

    // Increment region hit count
    const reg = (atlas.regions || []).find(r => r.id === region);
    if (reg) {
      reg.hitCount = (reg.hitCount || 0) + 1;
      reg.lastHit  = today;
    }

    await writeAtlasFile(atlas);

    // Write individual gap markdown
    await fs.mkdir(ATLAS_GAPS_DIR, { recursive: true });
    const gapMd = [
      `# ${id} — ${title}`,
      '',
      `**Date:** ${today}`,
      `**Region:** ${region}`,
      `**Agent:** ${agent || instanceConfig.readInstanceConfig().primaryAgentKey || 'agent'}`,
      `**Task:** ${taskId || '—'}`,
      '',
      '## Note',
      note || '—',
      '',
    ].join('\n');
    await fs.writeFile(path.join(ATLAS_GAPS_DIR, `${id}.md`), gapMd, 'utf-8');

    // Vault sync
    try { await vaultSync(`gap: record ${id} (${region})`); } catch (syncErr) {
      console.warn(`GAP: vault sync failed — ${syncErr.message}`);
    }

    res.json({ ok: true, gap });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// ---------------------------------------------------------------------------
// MCP Server — Model Context Protocol endpoints for swarm agents
// Docs: GET /mcp   Streamable-HTTP: POST /mcp   SSE: GET /mcp/sse
// ---------------------------------------------------------------------------

const MCP_API_KEY = process.env.MCP_API_KEY || ocConfig.mcpApiKey || null;

const mcpServer = vaultReader
  ? new McpServer({ vaultReader, vaultPath: VAULT_PATH, clawBridge, brainStore })
  : (brainStore ? new McpServer({ vaultReader: null, vaultPath: VAULT_PATH, clawBridge, brainStore }) : null);

/** Require Bearer token or X-Api-Key when MCP_API_KEY is configured. */
function mcpAuth(req, res, next) {
  if (!MCP_API_KEY) return next();           // no key = open on LAN/Tailscale
  const auth = req.headers.authorization || '';
  const key  = auth.startsWith('Bearer ') ? auth.slice(7).trim()
             : (req.headers['x-api-key'] || '').trim();
  if (key !== MCP_API_KEY)
    return res.status(401).json({ jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Unauthorized' } });
  next();
}

/** CORS preflight for /mcp/* — agents on other hosts need this. */
app.options('/mcp', (req, res) => {
  res.setHeader('Access-Control-Allow-Origin',  '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Api-Key');
  res.sendStatus(204);
});
app.options('/mcp/:any*', (req, res) => {
  res.setHeader('Access-Control-Allow-Origin',  '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Api-Key');
  res.sendStatus(204);
});

/**
 * GET /mcp — discovery endpoint.
 * Returns server info, available tools, transport URLs, and auth requirements.
 */
app.get('/mcp', mcpAuth, (req, res) => {
  const tools = mcpServer ? mcpServer.tools() : [];
  res.json({
    name:        'OverClaw MCP Server',
    version:     '2.0.0',
    description: 'Swarm task board and coordination tools for AI agents',
    protocols:   ['2024-11-05', '2025-03-26'],
    transports: {
      streamableHttp: { method: 'POST', url: '/mcp',         note: 'MCP 2025-03-26, preferred' },
      sse:            { method: 'GET',  url: '/mcp/sse',      note: 'MCP 2024-11-05, for Cursor/legacy clients' },
      sseMessage:     { method: 'POST', url: '/mcp/message',  note: 'SSE transport message endpoint' },
    },
    auth: MCP_API_KEY ? 'Bearer token required (Authorization: Bearer <key> or X-Api-Key header)' : 'Open (no auth required)',
    tools: tools.map(t => ({ name: t.name, description: t.description })),
    available: !!mcpServer,
  });
});

/**
 * POST /mcp — Streamable HTTP transport (MCP 2025-03-26).
 * Single endpoint for all JSON-RPC messages; supports single and batch.
 */
app.post('/mcp', mcpAuth, async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  if (!mcpServer)
    return res.status(503).json({ jsonrpc: '2.0', id: null, error: { code: -32603, message: 'MCP server not available (vault not loaded)' } });

  const body = req.body;
  if (!body) return res.status(400).json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error: empty body' } });

  try {
    const ctx = { agentName: req.headers['x-agent-name'] || 'agent' };
    // Batch requests
    if (Array.isArray(body)) {
      const results = (await Promise.all(body.map(msg => mcpServer.dispatch(msg, ctx)))).filter(r => r !== null);
      return res.json(results);
    }
    if (body.jsonrpc !== '2.0')
      return res.status(400).json({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } });

    const result = await mcpServer.dispatch(body, ctx);
    // Notifications (no id) — 202 with no body
    if (result === null) return res.status(202).end();
    res.json(result);
  } catch (err) {
    console.error('[MCP POST] error:', err.message);
    res.status(500).json({ jsonrpc: '2.0', id: null, error: { code: -32603, message: err.message } });
  }
});

/**
 * GET /mcp/sse — SSE transport (MCP 2024-11-05).
 * Client connects here; server sends an `endpoint` event with the POST URL,
 * then keeps the stream open for response delivery.
 */
app.get('/mcp/sse', mcpAuth, (req, res) => {
  res.setHeader('Content-Type',                'text/event-stream');
  res.setHeader('Cache-Control',               'no-cache');
  res.setHeader('Connection',                  'keep-alive');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.flushHeaders();

  if (!mcpServer) {
    res.write(`event: error\ndata: ${JSON.stringify({ message: 'Vault not available' })}\n\n`);
    return res.end();
  }

  const sessionId = mcpServer.attachSse(res);
  req.on('close', () => mcpServer.detachSse(sessionId));
});

/**
 * POST /mcp/message — SSE transport message handler (MCP 2024-11-05).
 * Client sends JSON-RPC here; server returns 202 immediately and pushes
 * the response over the SSE stream.
 */
app.post('/mcp/message', mcpAuth, async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  if (!mcpServer)
    return res.status(503).json({ error: 'MCP server not available' });

  const { sessionId } = req.query;
  const body = req.body;

  if (!body || body.jsonrpc !== '2.0')
    return res.status(400).json({ error: 'Invalid JSON-RPC 2.0 request' });

  // Ack immediately so the client knows the message was received
  res.status(202).end();

  try {
    const result = await mcpServer.dispatch(body);
    if (result !== null && sessionId) {
      mcpServer.sendSse(sessionId, result);
    }
  } catch (err) {
    console.error('[MCP SSE message] error:', err.message);
    if (sessionId) {
      mcpServer.sendSse(sessionId, {
        jsonrpc: '2.0', id: body.id ?? null,
        error: { code: -32603, message: err.message },
      });
    }
  }
});

// ---------------------------------------------------------------------------
// REST agent API — simple HTTP shortcuts for non-MCP agents
// These endpoints wrap the same MCP tool logic but speak plain REST.
// ---------------------------------------------------------------------------

/** Auth for REST agent API — same key as MCP, or open if no key set. */
const agentApiAuth = mcpAuth;

/**
 * GET /api/agent/tasks?agent=<shortname>[&status=inbox|in_progress|blocked|all]
 * Returns tasks assigned to the agent, grouped by section.
 */
app.get('/api/agent/tasks', agentApiAuth, async (req, res) => {
  if (!mcpServer) return vaultUnavailable(res);
  const agent  = (req.query.agent  || '').toLowerCase();
  const status = (req.query.status || 'all');
  if (!agent) return res.status(400).json({ error: 'agent query param required' });
  try {
    const result = await mcpServer._getMyTasks({ agent, status });
    res.json(result);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

/**
 * POST /api/agent/tasks/:taskId/claim
 * Body: { agent }
 */
app.post('/api/agent/tasks/:taskId/claim', agentApiAuth, async (req, res) => {
  if (!mcpServer) return vaultUnavailable(res);
  const { agent } = req.body || {};
  if (!agent) return res.status(400).json({ error: 'agent required in body' });
  try {
    const result = await mcpServer._claimTask({ taskId: req.params.taskId, agent });
    res.json(result);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

/**
 * POST /api/agent/tasks/:taskId/complete
 * Body: { agent, output }
 */
app.post('/api/agent/tasks/:taskId/complete', agentApiAuth, async (req, res) => {
  if (!mcpServer) return vaultUnavailable(res);
  const { agent, output } = req.body || {};
  if (!agent || !output) return res.status(400).json({ error: 'agent and output required in body' });
  try {
    const result = await mcpServer._completeTask({ taskId: req.params.taskId, agent, output });
    res.json(result);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

/**
 * POST /api/agent/tasks/:taskId/block
 * Body: { agent, reason }
 */
app.post('/api/agent/tasks/:taskId/block', agentApiAuth, async (req, res) => {
  if (!mcpServer) return vaultUnavailable(res);
  const { agent, reason } = req.body || {};
  if (!agent || !reason) return res.status(400).json({ error: 'agent and reason required in body' });
  try {
    const result = await mcpServer._blockTask({ taskId: req.params.taskId, agent, reason });
    res.json(result);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

/**
 * POST /api/agent/tasks/:taskId/note
 * Body: { agent, note }
 */
app.post('/api/agent/tasks/:taskId/note', agentApiAuth, async (req, res) => {
  if (!mcpServer) return vaultUnavailable(res);
  const { agent, note } = req.body || {};
  if (!agent || !note) return res.status(400).json({ error: 'agent and note required in body' });
  try {
    const result = await mcpServer._addTaskNote({ taskId: req.params.taskId, agent, note });
    res.json(result);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

/**
 * GET /api/agent/notifications?agent=<shortname>
 * Returns unread notification files.
 */
app.get('/api/agent/notifications', agentApiAuth, async (req, res) => {
  if (!mcpServer) return vaultUnavailable(res);
  const agent = (req.query.agent || '').toLowerCase();
  if (!agent) return res.status(400).json({ error: 'agent query param required' });
  try {
    const result = await mcpServer._getNotifications({ agent });
    res.json(result);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

/**
 * POST /api/agent/notifications/handled
 * Body: { agent, filename }
 */
app.post('/api/agent/notifications/handled', agentApiAuth, async (req, res) => {
  if (!mcpServer) return vaultUnavailable(res);
  const { agent, filename } = req.body || {};
  if (!agent || !filename) return res.status(400).json({ error: 'agent and filename required in body' });
  try {
    const result = await mcpServer._markNotificationHandled({ agent, filename });
    res.json(result);
  } catch (err) { res.status(500).json({ error: err.message }); }
});


// Unauthenticated build/version info (also used to verify CI/CD deploys).
app.get('/api/version', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json(getVersionPayload());
});

app.get('/version', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.render('version', {
    title: 'OverClaw Version',
    currentPath: '/version',
    version: getVersionPayload()
  });
});

// Release tracker: read-only /releases page and /api/releases (behind the login gate).
let releaseTracker = null;
try {
  releaseTracker = releases.createReleaseTracker({ registry: releases.loadRegistry() });
} catch (err) {
  console.warn('Release tracker disabled: ' + err.message);
}
releases.registerReleasesRoutes(app, { tracker: releaseTracker });
spend.registerSpendRoutes(app, { brainStore });

// Brain Archive: per-agent archive storage under /api/brain/archive (Brain auth).
// Off unless config/archive.json (or OVERCLAW_ARCHIVE_CONFIG) exists. See docs/archive.md.
let archiveStore = null;
try {
  archiveStore = archive.createArchiveStoreFromConfig({ brainStore, forbiddenRoots: [VAULT_PATH, OVERCLAW_DATA_DIR] });
  if (archiveStore) console.log('Brain Archive enabled');
} catch (err) {
  console.warn('Brain Archive disabled: ' + err.message);
}
// Remote ingest poller (object store, outbound only). Off unless archive.json has remote.enabled: true.
try {
  require('./lib/archiveRemoteHost').startFromConfig({ store: archiveStore });
} catch (err) {
  console.warn('Brain Archive remote ingest disabled: ' + err.message);
}

// Simple /status route
app.get('/status', (req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

// ---------------------------------------------------------------------------
// Background vault sync REMOVED
// ---------------------------------------------------------------------------
// vault-sync / git pull is no longer used. All writes go through BrainStore.
// VaultReader is kept for heartbeat scanning only (read-only filesystem).

// ---------------------------------------------------------------------------
// Brain Auth middleware — bearer token (agents) OR session cookie (users)
// ---------------------------------------------------------------------------
function brainAuth(req, res, next) {
  // 1. Bearer token (agents)
  const auth = req.headers.authorization || '';
  const bearerKey = auth.startsWith('Bearer ') ? auth.slice(7).trim()
                  : (req.headers['x-api-key'] || '').trim();
  if (MCP_API_KEY && bearerKey === MCP_API_KEY) {
    req.brainActor = { type: 'agent', name: req.headers['x-agent-name'] || 'agent' };
    return next();
  }
  // 2. Session cookie (browser users)
  if (brainStore) {
    const cookies = parseCookies(req.headers.cookie || '');
    const token   = cookies['brain_session'];
    if (token) {
      const session = brainStore.getSession(token);
      if (session) {
        req.brainActor = { type: 'user', name: session.username, role: session.role };
        // /api/brain/ skips the global gate, so viewer writes are refused here.
        // Reads stay open to any signed-in role. Bearer-key agents already returned above.
        if (isWriteMethod(req.method) && !canWrite(session.role)) return denyWrite(req, res);
        return next();
      }
    }
  }
  // Neither bearer nor session — redirect browsers, reject API callers
  const wantsBrowser = !auth && (req.headers.accept || '').includes('text/html');
  if (wantsBrowser) {
    return res.redirect('/login?next=' + encodeURIComponent(req.originalUrl));
  }
  return res.status(401).json({ error: 'Unauthorized' });
}

function parseCookies(str) {
  const out = {};
  for (const part of str.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k) out[k.trim()] = decodeURIComponent(v.join('='));
  }
  return out;
}

// ---------------------------------------------------------------------------
// Auth routes — /auth/login, /auth/logout, /auth/me
// ---------------------------------------------------------------------------
const bcrypt = require('bcrypt');

// Coarse per-IP cap on top of the per-IP and per-username limiter in lib/auth.js.
const loginRateLimit = require('express-rate-limit').rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 30,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  handler: (req, res) => {
    if (req.is('application/x-www-form-urlencoded')) return res.redirect(303, '/login?error=Too%20many%20attempts.%20Try%20again%20later');
    return res.status(429).json({ error: 'Too many attempts. Try again later' });
  },
});
app.post('/auth/login', loginRateLimit, auth.login);
app.post('/auth/logout', auth.logout);

app.get('/auth/me', brainAuth, (req, res) => {
  res.json({ actor: req.brainActor });
});

// ---------------------------------------------------------------------------
// Brain REST API — /api/brain/*
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Agent assignment pings — /settings/agent-pings, /api/agent-webhooks
// ---------------------------------------------------------------------------
app.get('/settings/agent-pings', brainAuth, (req, res) => {
  res.render('agent-pings', { title: 'Agent Pings', currentPath: '/settings/agent-pings' });
});
app.get('/api/agent-webhooks', brainAuth, async (req, res) => {
  await refreshAgentRoster(false);
  res.json({ agents: instanceConfig.getAgentsList(), webhooks: agentWebhooks.list() });
});
app.post('/api/agent-webhooks/:agent', brainAuth, (req, res) => {
  try {
    const b = req.body || {};
    res.json({ ok: true, webhook: agentWebhooks.set(req.params.agent, { url: b.url, secret: b.secret, header: b.header }) });
  } catch (e) { res.status(400).json({ error: e.message }); }
});
app.delete('/api/agent-webhooks/:agent', brainAuth, (req, res) => {
  agentWebhooks.remove(req.params.agent);
  res.json({ ok: true });
});
app.post('/api/agent-webhooks/:agent/test', brainAuth, async (req, res) => {
  const r = await agentWebhooks.notify(req.params.agent, {
    event: 'test', taskId: null, title: 'OverClaw test ping (no task, do nothing)',
    assignedAt: new Date().toISOString(),
  });
  res.json(r);
});

function requireBrain(req, res) {
  if (!brainStore) { res.status(503).json({ error: 'BrainStore unavailable' }); return false; }
  return true;
}

archive.registerArchiveRoutes(app, { store: archiveStore, auth: brainAuth, express });

// GET /api/brain/doc?path=
app.get('/api/brain/doc', brainAuth, (req, res) => {
  if (!requireBrain(req, res)) return;
  const docPath = req.query.path;
  if (!docPath) return res.status(400).json({ error: 'path required' });
  const agentName = req.brainActor?.name || 'unknown';
  try {
    const doc = brainStore.getDoc(docPath);
    if (!doc) {
      brainStore.logActivity(agentName, 'read', docPath, false);
      return res.status(404).json({ error: 'Not found' });
    }
    brainStore.logActivity(agentName, 'read', docPath, true);
    res.json(doc);
  } catch (err) {
    brainStore.logActivity(agentName, 'read', docPath, false);
    res.status(500).json({ error: err.message });
  }
});

// PUT /api/brain/doc?path=  body: { content, changeNote? }
app.put('/api/brain/doc', brainAuth, (req, res) => {
  if (!requireBrain(req, res)) return;
  const docPath = req.query.path;
  if (!docPath) return res.status(400).json({ error: 'path required' });
  const { content, changeNote } = req.body || {};
  if (typeof content !== 'string') return res.status(400).json({ error: 'content (string) required' });
  const updatedBy = req.brainActor?.name || 'unknown';
  try {
    const result = brainStore.putDoc(docPath, content, { updatedBy, changeNote });
    brainStore.logActivity(updatedBy, 'write', docPath);
    res.json({ ok: true, ...result, path: docPath });
  } catch (err) {
    console.error('[brain PUT] error:', err.message);
    res.status(500).json({ ok: false, error: err.message });
  }
});

// DELETE /api/brain/doc?path=
app.delete('/api/brain/doc', brainAuth, (req, res) => {
  if (!requireBrain(req, res)) return;
  const docPath = req.query.path;
  if (!docPath) return res.status(400).json({ error: 'path required' });
  const result = brainStore.deleteDoc(docPath);
  res.json({ ok: true, ...result });
});

// POST /api/brain/move  body: { from, to }
app.post('/api/brain/move', brainAuth, (req, res) => {
  if (!requireBrain(req, res)) return;
  const { from, to } = req.body || {};
  if (!from || !to) return res.status(400).json({ error: 'from and to required' });
  try {
    const result = brainStore.moveDoc(from, to, { updatedBy: req.brainActor?.name || 'unknown' });
    res.json({ ok: true, ...result });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});


// GET /api/brain/graph — knowledge graph of Brain documents (no document bodies)
function sendBrainGraph(req, res) {
  if (!requireBrain(req, res)) return;
  try {
    res.set('Cache-Control', 'no-store');
    res.json(brainStore.buildGraph());
  } catch (err) {
    console.error('[brain/graph] error:', err.message);
    res.status(500).json({ error: 'Failed to build graph', details: err.message });
  }
}
app.get('/api/brain/graph', brainAuth, sendBrainGraph);
app.get('/api/vault/graph', brainAuth, sendBrainGraph);

// GET /api/brain/list?dir=&recursive=
app.get('/api/brain/list', brainAuth, (req, res) => {
  if (!requireBrain(req, res)) return;
  const dir       = req.query.dir || '';
  const recursive = req.query.recursive === 'true' || req.query.recursive === '1';
  const items     = brainStore.listDir(dir, { recursive });
  res.json({ dir, items });
});

// GET /api/brain/tree?dir=
app.get('/api/brain/tree', brainAuth, (req, res) => {
  if (!requireBrain(req, res)) return;
  const dir  = req.query.dir || '';
  const tree = brainStore.getTree(dir);
  res.json(tree);
});

// GET /api/brain/search?q=&dir=&limit=&offset=
// Prefix search of title, path, and content. limit is capped at 50.
app.get('/api/brain/search', brainAuth, (req, res) => {
  if (!requireBrain(req, res)) return;
  const q = String(req.query.q || '');
  const dir = String(req.query.dir || '');
  const requested = parseInt(req.query.limit, 10);
  const limit = Math.min(50, Math.max(1, Number.isFinite(requested) && requested > 0 ? requested : 20));
  const offsetRaw = parseInt(req.query.offset, 10);
  const offset = Number.isFinite(offsetRaw) && offsetRaw > 0 ? offsetRaw : 0;
  if (!q.trim()) return res.status(400).json({ error: 'q required' });
  try {
    const page = brainStore.search(q, { limit, dir, offset, detail: true });
    res.json({ q, total: page.total, offset: page.offset, limit: page.limit, results: page.results });
  } catch (err) {
    res.json({ q, total: 0, offset, limit, results: [] });
  }
});

// GET /api/brain/history?path=&limit=
app.get('/api/brain/history', brainAuth, (req, res) => {
  if (!requireBrain(req, res)) return;
  const docPath = req.query.path;
  if (!docPath) return res.status(400).json({ error: 'path required' });
  const limit   = parseInt(req.query.limit) || 50;
  const history = brainStore.getHistory(docPath, { limit });
  res.json({ path: docPath, history });
});

// GET /api/brain/version?path=&v=
app.get('/api/brain/version', brainAuth, (req, res) => {
  if (!requireBrain(req, res)) return;
  const docPath = req.query.path;
  const version = parseInt(req.query.v);
  if (!docPath || !version) return res.status(400).json({ error: 'path and v required' });
  const ver = brainStore.getVersion(docPath, version);
  if (!ver) return res.status(404).json({ error: 'Version not found' });
  res.json(ver);
});

// POST /api/brain/restore  body: { path, version }
app.post('/api/brain/restore', brainAuth, (req, res) => {
  if (!requireBrain(req, res)) return;
  const { path: docPath, version } = req.body || {};
  if (!docPath || !version) return res.status(400).json({ error: 'path and version required' });
  try {
    const result = brainStore.restoreVersion(docPath, version, { updatedBy: req.brainActor?.name || 'unknown' });
    res.json({ ok: true, ...result });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// GET /api/brain/stats
app.get('/api/brain/stats', brainAuth, (req, res) => {
  if (!requireBrain(req, res)) return;
  res.json(brainStore.stats());
});

// Browser UI routes
app.get('/brain', brainAuth, (req, res) => {
  res.render('brain-browse', { title: 'AI Brain', actor: req.brainActor });
});
app.get('/brain/doc', (req, res) => {
  // Redirect /brain/doc?path=... → /brain?path=... (brain-browse is the unified editor)
  const target = '/brain' + (req.query.path ? '?path=' + encodeURIComponent(req.query.path) : '');
  res.redirect(302, target);
});
app.get('/brain/history', brainAuth, (req, res) => {
  res.render('brain-history', { title: 'AI Brain History', actor: req.brainActor, docPath: req.query.path || '' });
});
app.get('/brain/login', (req, res) => {
  const next = typeof req.query.next === 'string' ? req.query.next : '/brain';
  res.redirect(302, '/login?next=' + encodeURIComponent(next));
});

registerThemeRoutes(app, themeStore);

// ---------------------------------------------------------------------------
// Instruction lineage, friction log and agency scale (lib/lineage.js,
// docs/lineage.md). Friction is view-only and never raises alerts.
// ---------------------------------------------------------------------------
let lineageStore = null;
try {
  if (brainStore) lineageStore = new LineageStore(brainStore.db);
} catch (err) {
  console.warn(`Lineage store init failed: ${err.message}`);
}
function lineageDeleteAuth(req, res, next) {
  if (!MCP_API_KEY) return res.status(503).json({ ok: false, error: 'agent API key is not configured' });
  return agentApiAuth(req, res, next);
}
registerLineageRoutes(app, { store: lineageStore, brainStore, agentAuth: agentApiAuth, deleteAuth: lineageDeleteAuth });

// ---------------------------------------------------------------------------
// Portfolio security: inventory, states, owner approval, audit, scoring
// (lib/security.js, docs/security.md). State changes need the owner's
// signed-in approval; agent keys can only request.
// ---------------------------------------------------------------------------
let securityStore = null;
try {
  if (brainStore) {
    securityStore = new SecurityStore(brainStore.db, { catalog: loadCatalog() });
    const c = securityStore.catalog;
    const imp = securityStore.importCatalogAssets();
    console.log(`Security catalog ${c.version} (${c.source}): ${c.checks.length} checks, ${imp.catalog_assets} catalog assets, ${imp.created} added`);
  }
} catch (err) {
  console.warn(`Security store init failed: ${err.message}`);
}
function securityAgentAuth(req, res, next) {
  if (!MCP_API_KEY) return res.status(503).json({ ok: false, error: 'agent API key is not configured' });
  return agentApiAuth(req, res, next);
}
const security = registerSecurityRoutes(app, {
  store: securityStore,
  agentAuth: securityAgentAuth,
  getApprovers: () => {
    const v = (instanceConfig.readInstanceConfig() || {}).securityApprovers;
    return Array.isArray(v) ? v : [];
  },
  discoverSources: async () => {
    const inst = instanceConfig.readInstanceConfig() || {};
    let registry = []; let heartbeats = [];
    if (vaultReader) {
      try { registry = await vaultReader.getAgentRegistry(); } catch {}
      try { heartbeats = await vaultReader.getHeartbeats({ limit: 3000 }); } catch {}
    }
    return { instanceNodes: inst.nodes || [], registry, heartbeats, operator: inst.operatorName || null };
  },
});
if (securityStore && !demo) {
  // Discovery and a daily snapshot at start, then every 6 hours. Probes only
  // touch enabled assets with an https URL, read-only.
  const reloadCatalog = () => {
    try {
      const next = loadCatalog();
      if (next.hash && next.hash !== securityStore.catalog.hash) {
        securityStore.setCatalog(next);
        securityStore.importCatalogAssets();
        console.log(`Security catalog reloaded: ${next.version} (${next.source})`);
      }
    } catch (err) { console.warn(`Security catalog reload failed: ${err.message}`); }
  };
  const securityTick = async () => {
    reloadCatalog();
    try { await security.discover(); } catch (err) { console.warn(`Security discovery failed: ${err.message}`); }
    try { await security.probeAll(); } catch (err) { console.warn(`Security probe failed: ${err.message}`); }
    try { securityStore.snapshot(); } catch (err) { console.warn(`Security snapshot failed: ${err.message}`); }
  };
  setTimeout(securityTick, 15 * 1000).unref();
  setInterval(securityTick, 6 * 3600 * 1000).unref();
  setInterval(async () => {
    try { await security.probeFrequent(); } catch (err) { console.warn(`Security frequent probe failed: ${err.message}`); }
  }, 15 * 60 * 1000).unref();
}

// ---------------------------------------------------------------------------
// Start the server
const bindHost = process.env.BIND_HOST || ocConfig.bindHost || '127.0.0.1';
// Started directly (node index.js) it listens; required by a serverless entry
// (api/index.js) it just exports the Express app.
if (require.main === module) {
  app.listen(port, bindHost, () => {
    console.log(`OverClaw running at http://${bindHost}:${port}`);
  });
}
startFlagLedger();
module.exports = app;
