'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');
const BrainStore = require('../lib/BrainStore');
const {
  ThemeStore,
  ThemeError,
  validatePack,
  sanitizeExtraCss,
  THEME_TOKEN_KEYS,
  DEFAULT_THEME_ID,
} = require('../lib/themePacks');
const registerThemeRoutes = require('../lib/themeRoutes');

const BUILTIN = path.join(__dirname, '..', 'themes');

function tempStore(extra = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-themes-'));
  const store = new ThemeStore({
    builtinDir: extra.builtinDir || BUILTIN,
    userDir: path.join(root, 'themes'),
    settingsPath: path.join(root, 'ui-settings.json'),
    brainStore: extra.brainStore || null,
  });
  return { root, store };
}

function harborPack(id = 'harbor') {
  const raw = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'docs', 'sample-theme.json'), 'utf8'));
  raw.id = id;
  return raw;
}

function zipStored(files) {
  const parts = [];
  for (const [name, text] of Object.entries(files)) {
    const data = Buffer.from(text);
    const nameBuf = Buffer.from(name);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(0, 6);
    header.writeUInt16LE(0, 8);
    header.writeUInt32LE(data.length, 18);
    header.writeUInt32LE(data.length, 22);
    header.writeUInt16LE(nameBuf.length, 26);
    header.writeUInt16LE(0, 28);
    parts.push(header, nameBuf, data);
  }
  return Buffer.concat(parts);
}

test('built-in packs define every token and Matrix is the default', () => {
  const { store } = tempStore();
  const active = store.getActive();
  assert.equal(active.id, DEFAULT_THEME_ID);
  assert.equal(active.fallback, false);
  assert.equal(active.builtin, true);
  const ids = store.list().map(t => t.id);
  const builtins = ['desert-camo', 'galactic', 'highland', 'matrix', 'neutral', 'steam-railway', 'usa'];
  assert.deepEqual(ids.filter(id => builtins.includes(id)).sort(), builtins);
  for (const id of builtins) {
    const pack = store.get(id);
    const missing = THEME_TOKEN_KEYS.filter(key => !pack.tokens[key]);
    assert.deepEqual(missing, [], id + ' is missing tokens');
    assert.equal(pack.css.includes('<'), false);
    assert.match(pack.css, /:root\{/);
  }
  assert.equal(store.get('matrix').effects.includes('digital-rain'), true);
  assert.equal(store.get('usa').tokens['--oc-accent'].toLowerCase(), '#b22234');
  assert.equal(store.get('matrix').tokens['--oc-bg'].toLowerCase(), '#000000');
});

test('a missing preference file selects Matrix', () => {
  const { store } = tempStore();
  assert.equal(fs.existsSync(store.settingsPath), false);
  assert.equal(store.getActive().id, 'matrix');
});

test('an unknown saved id falls back to Matrix', () => {
  const { root, store } = tempStore();
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(store.settingsPath, JSON.stringify({ activeThemeId: 'missing-pack' }));
  const active = store.getActive();
  assert.equal(active.id, 'matrix');
  assert.equal(active.fallback, true);
});

test('setActive persists and a new store reads it', () => {
  const { root, store } = tempStore();
  const saved = store.setActive('usa');
  assert.equal(saved.id, 'usa');
  const again = new ThemeStore({
    builtinDir: BUILTIN,
    userDir: path.join(root, 'themes'),
    settingsPath: path.join(root, 'ui-settings.json'),
  });
  assert.equal(again.getActive().id, 'usa');
  assert.equal(again.reset().id, 'matrix');
  assert.equal(again.getActive().id, 'matrix');
});

test('setActive rejects an unknown id', () => {
  const { store } = tempStore();
  assert.throws(() => store.setActive('not-a-theme'), ThemeError);
});

test('built-in packs cannot be removed', () => {
  const { store } = tempStore();
  assert.throws(() => store.remove('matrix'), (err) => err instanceof ThemeError && err.status === 403);
  assert.throws(() => store.remove('usa'), (err) => err.status === 403);
  assert.throws(() => store.remove('desert-camo'), (err) => err.status === 403);
  assert.throws(() => store.remove('galactic'), (err) => err.status === 403);
  assert.throws(() => store.remove('steam-railway'), (err) => err.status === 403);
  assert.throws(() => store.remove('highland'), (err) => err.status === 403);
});

test('sample pack file validates and can be imported, then removed', () => {
  const { store } = tempStore();
  const raw = harborPack('harbor');
  const imported = store.importJson(raw);
  assert.equal(imported.id, 'harbor');
  assert.equal(imported.builtin, false);
  assert.equal(store.list().some(t => t.id === 'harbor'), true);
  assert.equal(store.get('harbor').tokens['--oc-bg'].toLowerCase(), '#06282e');
  store.setActive('harbor');
  assert.equal(store.getActive().id, 'harbor');
  const removed = store.remove('harbor');
  assert.equal(removed.removed, 'harbor');
  assert.equal(removed.active.id, 'matrix');
  assert.equal(store.list().some(t => t.id === 'harbor'), false);
});

test('import refuses to replace a built-in id', () => {
  const { store } = tempStore();
  const raw = harborPack('matrix');
  assert.throws(() => store.importJson(raw), /built-in/i);
});

test('validation rejects script, imports, and urls in CSS', () => {
  assert.throws(() => sanitizeExtraCss('body { background: url(javascript:alert(1)); }'), /disallowed/i);
  assert.throws(() => sanitizeExtraCss('@import "https://evil.example/x.css";'), /disallowed/i);
  assert.throws(() => sanitizeExtraCss('</style><script>alert(1)</script>'), /disallowed/i);
  assert.throws(() => sanitizeExtraCss('body { behavior: url(x.htc); }'), /disallowed/i);
  const raw = harborPack('harbor');
  raw.css = 'body::after { content: "<script>"; }';
  assert.throws(() => validatePack(raw), ThemeError);
  raw.css = '.ok { color: var(--oc-text); }';
  const pack = validatePack(raw);
  assert.match(pack.css, /\.ok/);
});

test('token values cannot smuggle a url or a style breakout', () => {
  const raw = harborPack('bad-token');
  raw.tokens['--oc-bg'] = 'url(https://evil.example/x)';
  assert.throws(() => validatePack(raw), /token value/i);
  raw.tokens['--oc-bg'] = '#06282e; } body{background:red';
  assert.throws(() => validatePack(raw), /token value/i);
});

test('ids reject traversal and uppercase', () => {
  const raw = harborPack('harbor');
  raw.id = '../harbor';
  assert.throws(() => validatePack(raw), /id/i);
  raw.id = 'Harbor';
  assert.throws(() => validatePack(raw), /id/i);
});

test('partial tokens inherit Matrix defaults', () => {
  const { store } = tempStore();
  const raw = {
    id: 'partial',
    name: 'Partial',
    tokens: {
      '--oc-bg': '#112233',
      '--oc-text': '#eef2f6',
      '--oc-accent': '#cc8800',
      '--oc-bg-card': '#223344',
      '--oc-border': '#334455',
      '--oc-theme-color': '#112233',
    },
  };
  store.importJson(raw);
  const pack = store.get('partial');
  assert.equal(pack.tokens['--oc-bg'], '#112233');
  assert.equal(pack.tokens['--oc-heat-4'], store.get('matrix').tokens['--oc-heat-4']);
});

test('zip import accepts theme.json plus extra.css and rejects traversal', () => {
  const { store } = tempStore();
  const raw = harborPack('fromzip');
  delete raw.css;
  const buf = zipStored({
    'fromzip/theme.json': JSON.stringify(raw),
    'fromzip/extra.css': '.oc-card { border-color: var(--oc-accent); }\n',
  });
  const imported = store.importZip(buf);
  assert.equal(imported.id, 'fromzip');
  assert.match(imported.css, /border-color: var\(--oc-accent\)/);

  const evil = zipStored({ '../theme.json': '{"id":"x"}' });
  assert.throws(() => store.importZip(evil), /not allowed|missing theme.json/i);
  const scripted = zipStored({
    'theme.json': JSON.stringify(harborPack('scripted')),
    'extra.css': 'body { background: url(https://evil.example/a.png); }',
  });
  assert.throws(() => store.importZip(scripted), /disallowed/i);
});

test('active theme is also stored in brain.db', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-brain-theme-'));
  const brain = new BrainStore(path.join(root, 'brain.db'));
  const store = new ThemeStore({
    builtinDir: BUILTIN,
    userDir: path.join(root, 'themes'),
    settingsPath: path.join(root, 'ui-settings.json'),
    brainStore: brain,
  });
  store.setActive('neutral');
  assert.equal(brain.getSetting('activeThemeId'), 'neutral');
  const again = new ThemeStore({
    builtinDir: BUILTIN,
    userDir: path.join(root, 'themes'),
    settingsPath: path.join(root, 'missing-settings.json'),
    brainStore: brain,
  });
  assert.equal(again.getActive().id, 'neutral');
  brain.close();
});

test('HTTP routes switch, reset, reject a bad import, and refuse to delete Matrix', async () => {
  const { store } = tempStore();
  const app = express();
  app.use(express.json({ limit: '256kb' }));
  // Stand in for the login gate: an admin session.
  app.use((req, res, next) => { req.authUser = { username: 'qa-admin', role: 'admin' }; req.authVia = 'session'; next(); });
  registerThemeRoutes(app, store, { logger: { log() {}, warn() {} } });
  const server = await new Promise((resolve) => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
  });
  const base = 'http://127.0.0.1:' + server.address().port;
  try {
    const active = await fetch(base + '/api/themes/active').then(r => r.json());
    assert.equal(active.id, 'matrix');
    const switched = await fetch(base + '/api/themes/active', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'usa' }),
    }).then(r => r.json());
    assert.equal(switched.id, 'usa');
    const reset = await fetch(base + '/api/themes/reset', { method: 'POST' }).then(r => r.json());
    assert.equal(reset.id, 'matrix');
    const bad = await fetch(base + '/api/themes/import', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pack: { id: 'nope', name: 'Nope', tokens: {}, css: '<script>alert(1)</script>' } }),
    });
    assert.equal(bad.status, 400);
    const body = await bad.json();
    assert.match(body.error, /token|css|disallowed|required/i);
    const del = await fetch(base + '/api/themes/matrix', { method: 'DELETE' });
    assert.equal(del.status, 403);
    const manifest = await fetch(base + '/manifest.webmanifest').then(r => r.json());
    assert.equal(manifest.display, 'standalone');
    assert.equal(manifest.theme_color.toLowerCase(), '#000000');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('Desert Camo is a free built-in pack and is not the default', () => {
  const { store } = tempStore();
  const pack = store.get('desert-camo');
  assert.equal(pack.builtin, true);
  assert.equal(pack.active, false);
  assert.equal(store.getActive().id, 'matrix');
  assert.equal(pack.fonts.stylesheet, '');
  assert.equal(/url\s*\(/i.test(pack.css), false);
  const missing = THEME_TOKEN_KEYS.filter(key => !pack.tokens[key]);
  assert.deepEqual(missing, []);
  assert.match(pack.tokens['--oc-bg'], /^#2A261C$/i);
  assert.match(pack.tokens['--oc-accent'], /^#C4A35A$/i);
  assert.match(pack.tokens['--oc-text'], /^#EDE4D0$/i);
  assert.match(pack.description, /free/i);
  assert.match(pack.description, /original generic camo/i);
  assert.match(pack.css, /radial-gradient/);
  assert.equal(store.reset().id, 'matrix');
  assert.equal(store.getActive().id, 'matrix');
});

test('a theme query previews a pack without changing the saved default', () => {
  const { resolveRequestTheme } = require('../lib/themePacks');
  const { store } = tempStore();
  store.setActive('matrix');
  const preview = resolveRequestTheme(store, 'desert-camo');
  assert.equal(preview.pack.id, 'desert-camo');
  assert.equal(preview.preview, true);
  assert.equal(preview.defaultId, 'matrix');
  assert.equal(store.getActive().id, 'matrix');
  const ignored = resolveRequestTheme(store, '../x');
  assert.equal(ignored.pack.id, 'matrix');
  assert.equal(ignored.preview, false);
  const cleared = resolveRequestTheme(store, 'default');
  assert.equal(cleared.pack.id, 'matrix');
  assert.equal(cleared.preview, false);
});

test('GET ?theme= paints a preview and leaves the site default in place', async () => {
  const { store } = tempStore();
  const { resolveRequestTheme } = require('../lib/themePacks');
  const app = express();
  app.use((req, res, next) => {
    const resolved = resolveRequestTheme(store, req.query && req.query.theme);
    res.json({
      themeId: resolved.pack.id,
      defaultId: resolved.defaultId,
      preview: resolved.preview,
      saved: store.getActive().id,
    });
  });
  const server = await new Promise((resolve) => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
  });
  const base = 'http://127.0.0.1:' + server.address().port;
  try {
    const preview = await fetch(base + '/?theme=desert-camo').then(r => r.json());
    assert.equal(preview.themeId, 'desert-camo');
    assert.equal(preview.preview, true);
    assert.equal(preview.saved, 'matrix');
    const def = await fetch(base + '/').then(r => r.json());
    assert.equal(def.themeId, 'matrix');
    assert.equal(def.preview, false);
    assert.equal(store.getActive().id, 'matrix');
    const listed = await new Promise((resolve) => {
      const inner = express();
      inner.use(express.json());
      registerThemeRoutes(inner, store);
      const s = inner.listen(0, '127.0.0.1', async () => {
        const b = 'http://127.0.0.1:' + s.address().port;
        const pack = await fetch(b + '/api/themes/desert-camo').then(r => r.json());
        const active = await fetch(b + '/api/themes/active').then(r => r.json());
        s.close(() => resolve({ pack, active }));
      });
    });
    assert.equal(listed.pack.id, 'desert-camo');
    assert.equal(listed.active.id, 'matrix');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('Galactic is a free built-in pack and is not the default', () => {
  const { store } = tempStore();
  const pack = store.get('galactic');
  assert.equal(pack.builtin, true);
  assert.equal(pack.active, false);
  assert.equal(store.getActive().id, 'matrix');
  assert.equal(pack.fonts.stylesheet, '');
  assert.equal(/url\s*\(/i.test(pack.css), false);
  const missing = THEME_TOKEN_KEYS.filter(key => !pack.tokens[key]);
  assert.deepEqual(missing, []);
  assert.match(pack.tokens['--oc-bg'], /^#07080D$/i);
  assert.match(pack.tokens['--oc-accent'], /^#3CE0FF$/i);
  assert.match(pack.tokens['--oc-stripe'], /^#F0A020$/i);
  assert.match(pack.tokens['--oc-text'], /^#E8EEF8$/i);
  assert.match(pack.description, /free/i);
  assert.match(pack.css, /radial-gradient/);
  assert.match(pack.css, /prefers-reduced-motion/);
  assert.equal(store.reset().id, 'matrix');
  assert.equal(store.getActive().id, 'matrix');
});

test('a galactic query previews the pack without changing the saved default', () => {
  const { resolveRequestTheme } = require('../lib/themePacks');
  const { store } = tempStore();
  const preview = resolveRequestTheme(store, 'galactic');
  assert.equal(preview.pack.id, 'galactic');
  assert.equal(preview.preview, true);
  assert.equal(preview.defaultId, 'matrix');
  assert.equal(store.getActive().id, 'matrix');
});


test('Steam Railway is a free built-in pack and is not the default', () => {
  const { store } = tempStore();
  const pack = store.get('steam-railway');
  assert.equal(pack.builtin, true);
  assert.equal(pack.active, false);
  assert.equal(store.getActive().id, 'matrix');
  assert.equal(pack.fonts.stylesheet, '');
  assert.equal(/url\s*\(/i.test(pack.css), false);
  const missing = THEME_TOKEN_KEYS.filter(key => !pack.tokens[key]);
  assert.deepEqual(missing, []);
  assert.match(pack.tokens['--oc-bg'], /^#1A1712$/i);
  assert.match(pack.tokens['--oc-accent'], /^#C9A14A$/i);
  assert.match(pack.description, /free/i);
  assert.match(pack.css, /letter-spacing:\s*0\.14em/);
  assert.match(pack.css, /box-shadow/);
  assert.match(pack.css, /prefers-reduced-motion/);
  assert.equal(store.reset().id, 'matrix');
  assert.equal(store.getActive().id, 'matrix');
});

test('a steam-railway query previews the pack without changing the saved default', () => {
  const { resolveRequestTheme } = require('../lib/themePacks');
  const { store } = tempStore();
  const preview = resolveRequestTheme(store, 'steam-railway');
  assert.equal(preview.pack.id, 'steam-railway');
  assert.equal(preview.preview, true);
  assert.equal(preview.defaultId, 'matrix');
  assert.equal(store.getActive().id, 'matrix');
});

test('Highland is a free built-in pack and is not the default', () => {
  const { store } = tempStore();
  const pack = store.get('highland');
  assert.equal(pack.builtin, true);
  assert.equal(pack.active, false);
  assert.equal(store.getActive().id, 'matrix');
  assert.equal(pack.fonts.stylesheet, '');
  assert.equal(/url\s*\(/i.test(pack.css), false);
  const missing = THEME_TOKEN_KEYS.filter(key => !pack.tokens[key]);
  assert.deepEqual(missing, []);
  assert.match(pack.tokens['--oc-bg'], /^#1C1E1A$/i);
  assert.match(pack.tokens['--oc-accent'], /^#8B4A3A$/i);
  assert.match(pack.description, /free/i);
  assert.match(pack.css, /repeating-linear-gradient/);
  assert.match(pack.css, /text-shadow/);
  assert.match(pack.css, /prefers-reduced-motion/);
  assert.equal(store.reset().id, 'matrix');
  assert.equal(store.getActive().id, 'matrix');
});

test('a highland query previews the pack without changing the saved default', () => {
  const { resolveRequestTheme } = require('../lib/themePacks');
  const { store } = tempStore();
  const preview = resolveRequestTheme(store, 'highland');
  assert.equal(preview.pack.id, 'highland');
  assert.equal(preview.preview, true);
  assert.equal(preview.defaultId, 'matrix');
  assert.equal(store.getActive().id, 'matrix');
});

const {
  contrast, parseColor, composite, AA_TEXT, AA_UI,
} = require('../lib/contrast');

const TEXT_KEYS = [
  '--oc-text',
  '--oc-text-heading',
  '--oc-text-muted',
  '--oc-text-faint',
  '--oc-text-link',
  '--oc-accent-text',
];
const TEXT_SURFACES = [
  '--oc-bg',
  '--oc-bg-elevated',
  '--oc-bg-sunken',
  '--oc-bg-card',
  '--oc-bg-input',
  '--oc-bg-code',
  '--oc-bg-sidebar',
];
const STATUS_KEYS = ['inbox', 'progress', 'blocked', 'done', 'scheduled'];
const SEMANTIC_KEYS = ['success', 'warning', 'danger', 'info'];
// Packs whose named color/text token pairs were raised in the contrast fix.
const NAMED_PAIR_PACKS = new Set(['desert-camo', 'galactic', 'steam-railway', 'highland']);

function failList(lines) {
  return lines.join('\n');
}

test('contrast helper follows WCAG 2 relative luminance', () => {
  assert.equal(contrast('#000000', '#ffffff').toFixed(2), '21.00');
  assert.ok(contrast('#9A8B6E', '#3C3528') < AA_TEXT);
  assert.ok(contrast('#AA9D85', '#3C3528') >= AA_TEXT);
  const soft = parseColor('rgba(122, 143, 62, 0.16)');
  const card = parseColor('#3C3528');
  const painted = composite(soft, card);
  assert.ok(contrast('#DBE4B6', painted) >= AA_TEXT);
});

const LOGIN_SRC = fs.readFileSync(path.join(__dirname, '..', 'views', 'login.ejs'), 'utf8');
const LOGO_COLOR = LOGIN_SRC.match(/\.lg-logo\s*\{[^}]*color:\s*var\((--oc-[a-z0-9-]+)\)/i);
const logoKey = LOGO_COLOR && LOGO_COLOR[1];

function walkSourceFiles(dir, out = []) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const pth = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      if (ent.name === 'node_modules' || ent.name === '.git') continue;
      walkSourceFiles(pth, out);
    } else if (/\.(ejs|css|html)$/.test(ent.name)) {
      out.push(pth);
    }
  }
  return out;
}

// Map a CSS custom property used as `color:` (not border-color etc.) to its
// strictest size rule: 4.5:1 at normal size, 3:1 when only used as large text
// such as the 24px/800 login logo.
function textColorUseMins() {
  const mins = {};
  const re = /(?<![\w-])color\s*:\s*var\((--oc-[a-z0-9-]+)\)/gi;
  const files = [
    ...walkSourceFiles(path.join(__dirname, '..', 'views')),
    ...walkSourceFiles(path.join(__dirname, '..', 'public')),
  ];
  for (const file of files) {
    const src = fs.readFileSync(file, 'utf8');
    let m;
    re.lastIndex = 0;
    while ((m = re.exec(src))) {
      const key = m[1];
      if (key === '--oc-text-on-accent' || key.endsWith('-on-accent')) continue;
      const before = src.slice(Math.max(0, m.index - 400), m.index);
      const isLogo = /\.lg-logo\s*\{[^}]*$/.test(before);
      const required = isLogo ? AA_UI : AA_TEXT;
      mins[key] = Math.max(mins[key] || 0, required);
    }
  }
  return mins;
}

const accentTextMin = textColorUseMins();
const accentUsedAsText = Boolean(accentTextMin['--oc-accent']);

test('login logo uses a dedicated text token, not the button fill', () => {
  assert.ok(logoKey, 'expected .lg-logo to set color with a theme token');
  assert.notEqual(logoKey, '--oc-accent', 'logo text must not share the button fill token');
  assert.ok(
    logoKey === '--oc-accent-text' || logoKey === '--oc-text-logo' || logoKey === '--oc-text-link',
    `unexpected logo token ${logoKey}`,
  );
});

test('every built-in theme pack meets WCAG AA on text and badge token pairs', () => {
  const { store } = tempStore();
  const packs = store.list().filter(p => p.builtin);
  assert.ok(packs.length >= 7, 'expected the built-in packs to be present');
  const failures = [];

  for (const pack of packs) {
    const tok = pack.tokens;
    const id = pack.id;

    function need(fgName, bgName, min, label, fgValue, bgValue) {
      const ratio = contrast(fgValue, bgValue);
      if (ratio == null) {
        failures.push(`${id}: could not parse ${label} (${fgName}=${fgValue}, ${bgName}=${bgValue})`);
        return;
      }
      if (ratio + 1e-9 < min) {
        failures.push(`${id}: ${label} ${fgName} on ${bgName} is ${ratio.toFixed(2)}:1, need ${min}:1`);
      }
    }

    for (const fgName of TEXT_KEYS) {
      for (const bgName of TEXT_SURFACES) {
        need(fgName, bgName, AA_TEXT, 'text', tok[fgName], tok[bgName]);
      }
    }
    need('--oc-text-header', '--oc-bg-header', AA_TEXT, 'text', tok['--oc-text-header'], tok['--oc-bg-header']);
    need('--oc-text-on-accent', '--oc-accent', AA_TEXT, 'text', tok['--oc-text-on-accent'], tok['--oc-accent']);

    function checkStatusFamily(prefix, key) {
      const colorName = prefix === 'status' ? `--oc-status-${key}` : `--oc-${key}`;
      const textName = colorName + '-text';
      const softName = prefix === 'status' ? null : `--oc-${key}-soft`;
      for (const bgName of ['--oc-bg', '--oc-bg-card', '--oc-bg-elevated']) {
        need(textName, bgName, AA_TEXT, 'status text', tok[textName], tok[bgName]);
        need(colorName, bgName, AA_UI, 'non-text', tok[colorName], tok[bgName]);
        if (softName) {
          const soft = parseColor(tok[softName]);
          const surface = parseColor(tok[bgName]);
          if (!soft || !surface) {
            failures.push(`${id}: could not parse ${softName} over ${bgName}`);
          } else {
            const painted = composite(soft, surface);
            const ratio = contrast(tok[textName], painted);
            if (ratio == null || ratio + 1e-9 < AA_TEXT) {
              failures.push(`${id}: badge ${textName} on ${softName} over ${bgName} is ${ratio == null ? 'n/a' : ratio.toFixed(2)}:1, need ${AA_TEXT}:1`);
            }
          }
        }
      }
      if (NAMED_PAIR_PACKS.has(id)) {
        need(textName, colorName, AA_UI, 'named pair', tok[textName], tok[colorName]);
      }
    }

    for (const key of STATUS_KEYS) checkStatusFamily('status', key);
    for (const key of SEMANTIC_KEYS) checkStatusFamily('semantic', key);

    // Login logo is 24px/800 (large text, 3:1). If the same token is used as
    // normal-size text anywhere, require 4.5:1. --oc-accent is checked the
    // same way when it is used as a text color (not as a button fill or border).
    const logoMin = accentTextMin[logoKey] || AA_UI;
    need(logoKey, '--oc-bg-card', logoMin, 'logo text', tok[logoKey], tok['--oc-bg-card']);
    need(logoKey, '--oc-bg', logoMin, 'logo text', tok[logoKey], tok['--oc-bg']);
    if (logoKey !== '--oc-accent' && accentUsedAsText) {
      const accentMin = accentTextMin['--oc-accent'] || AA_UI;
      need('--oc-accent', '--oc-bg-card', accentMin, 'accent text', tok['--oc-accent'], tok['--oc-bg-card']);
      need('--oc-accent', '--oc-bg', accentMin, 'accent text', tok['--oc-accent'], tok['--oc-bg']);
    }
  }

  assert.equal(failures.length, 0, failList(failures));
});

// ---------------------------------------------------------------------------
// Swarm Reactor payload modal and the always-dark reactor panel.
// ---------------------------------------------------------------------------
const REACTOR_CSS = fs.readFileSync(path.join(__dirname, '..', 'public', 'swarm-reactor.css'), 'utf8');
const FEED_CSS = fs.readFileSync(path.join(__dirname, '..', 'public', 'swarm-feed.css'), 'utf8');

test('payload modal text and surface tokens meet WCAG AA in every built-in pack', () => {
  const { store } = tempStore();
  const failures = [];
  const text = ['--oc-text', '--oc-text-heading', '--oc-text-muted', '--oc-text-link', '--oc-accent-text'];
  // Surfaces the modal paints: card (panel), sunken (badge), code (preview), elevated (close and secondary buttons).
  const surfaces = ['--oc-bg-card', '--oc-bg-sunken', '--oc-bg-code', '--oc-bg-elevated'];
  for (const pack of store.list().filter(p => p.builtin)) {
    const tok = pack.tokens;
    for (const fg of text) {
      for (const bg of surfaces) {
        const r = contrast(tok[fg], tok[bg]);
        if (r == null || r + 1e-9 < AA_TEXT) failures.push(`${pack.id}: modal ${fg} on ${bg} is ${r == null ? 'n/a' : r.toFixed(2)}:1`);
      }
    }
    // Primary button label on the fill. The hover state only underlines, so no second fill is needed.
    {
      const r = contrast(tok['--oc-text-on-accent'], tok['--oc-accent']);
      if (r == null || r + 1e-9 < AA_TEXT) failures.push(`${pack.id}: modal --oc-text-on-accent on --oc-accent is ${r == null ? 'n/a' : r.toFixed(2)}:1`);
    }
    // Focus ring is --oc-accent-text on the card, which is a UI component: 3:1.
    const ring = contrast(tok['--oc-accent-text'], tok['--oc-bg-card']);
    if (ring == null || ring + 1e-9 < AA_UI) failures.push(`${pack.id}: focus ring ${ring}`);
  }
  assert.equal(failures.length, 0, failList(failures));
});

test('payload modal CSS only uses theme tokens for color', () => {
  const rules = REACTOR_CSS.split('}').filter(r => /(^|\s)\.pl-[a-z-]+[^{]*\{/.test(r) || /html\.pl-open/.test(r));
  assert.ok(rules.length > 10, 'expected the modal rules');
  const allowed = new Set([
    '--oc-bg-card', '--oc-bg-sunken', '--oc-bg-code', '--oc-bg-elevated', '--oc-text', '--oc-text-heading', '--oc-text-muted',
    '--oc-text-link', '--oc-accent-text', '--oc-accent', '--oc-text-on-accent', '--oc-border', '--oc-border-strong',
    '--oc-overlay', '--oc-shadow-lg', '--oc-font-sans', '--oc-font-mono',
  ]);
  const bad = [];
  for (const rule of rules) {
    const body = rule.slice(rule.indexOf('{') + 1);
    for (const m of body.matchAll(/var\((--[a-z0-9-]+)/g)) if (!allowed.has(m[1])) bad.push(m[1]);
    for (const decl of body.split(';')) {
      const prop = decl.split(':')[0].trim();
      if (/^(color|background(-color)?)$/.test(prop) && !/var\(--oc-/.test(decl)) bad.push(decl.trim());
      if (/^border(-color)?$/.test(prop) && /#[0-9a-f]{3,8}\b|rgba?\(/i.test(decl.split(':').slice(1).join(':')) && !/var\(--oc-/.test(decl)) bad.push(decl.trim());
    }
  }
  assert.deepEqual([...new Set(bad)], []);
});

test('the reactor panel keeps AA text on its fixed dark palette in every theme', () => {
  // The brightest point of the panel gradient (rgb 20,14,8) is the worst case for light text.
  const panelHex = '#140e08';
  const panel = parseColor(panelHex);
  assert.ok(panel);
  const text = [['#f2efe8', 'main text'], ['#ff9a3c', 'accent']];
  for (const [c, label] of text) {
    const r = contrast(c, panelHex);
    assert.ok(r >= AA_TEXT, `${label} ${c} on the panel is ${r.toFixed(2)}:1`);
  }
  // Dimmed copy: the lowest alpha the reactor CSS uses on body text over the panel.
  const alphas = [...REACTOR_CSS.matchAll(/color:\s*rgba\(242,\s*239,\s*232,\s*([0-9.]+)\)/g)].map(m => Number(m[1]));
  assert.ok(alphas.length > 0);
  for (const a of alphas) {
    const painted = composite({ ...parseColor('#f2efe8'), a }, panel);
    const r = contrast(painted, panel);
    assert.ok(r >= AA_TEXT, `rgba(242,239,232,${a}) on the panel is ${r.toFixed(2)}:1`);
  }
});

test('feed badge chips are solid dark chips so they read on light and dark packs', () => {
  assert.match(FEED_CSS, /--lf-badge-bg:\s*#[0-9a-f]{6}\s*;/i);
  const chip = parseColor(FEED_CSS.match(/--lf-badge-bg:\s*(#[0-9a-f]{6})/i)[1]);
  for (const name of ['--lf-orange', '--lf-checkin', '--lf-muted', '--lf-alert']) {
    const hex = FEED_CSS.match(new RegExp(name + ':\\s*(#[0-9a-f]{6})', 'i'));
    assert.ok(hex, name);
    const r = contrast(hex[1], FEED_CSS.match(/--lf-badge-bg:\s*(#[0-9a-f]{6})/i)[1]);
    assert.ok(r >= AA_TEXT, `${name} on the chip is ${r.toFixed(2)}:1`);
  }
  assert.ok(chip);
});

// ---------------------------------------------------------------------------
// Agent name colors (clamped per pack) and status pills on cards.
// ---------------------------------------------------------------------------
const { uniqueAgentColorValues } = require('../lib/instanceConfig');
const { clampToContrast, inkColor, toHex, rgbToHsl } = require('../lib/contrast');

test('every configured agent color, clamped, meets AA text on the card in every pack', () => {
  const { store } = tempStore();
  const swatches = uniqueAgentColorValues();
  assert.ok(swatches.length >= 12, 'expected the roster and heatmap palettes');
  const failures = [];
  for (const pack of store.list().filter(p => p.builtin)) {
    const card = pack.tokens['--oc-bg-card'];
    for (const raw of swatches) {
      const before = contrast(raw, card);
      const painted = clampToContrast(raw, card, AA_TEXT);
      const after = contrast(painted, card);
      if (after == null || after + 1e-9 < AA_TEXT) {
        failures.push(`${pack.id}: ${raw} clamped to ${painted} on --oc-bg-card is ${after == null ? 'n/a' : after.toFixed(2)}:1`);
        continue;
      }
      // Hue is preserved unless we had to fall back to black or white.
      if (painted !== '#000000' && painted !== '#ffffff') {
        const a = rgbToHsl(parseColor(raw));
        const b = rgbToHsl(parseColor(painted));
        const dh = Math.min(Math.abs(a.h - b.h), 1 - Math.abs(a.h - b.h));
        if (dh > 0.02) failures.push(`${pack.id}: ${raw} -> ${painted} changed hue by ${(dh * 360).toFixed(1)} deg`);
      }
      // A fill used as a graphic (the small initial) meets 3:1 on the card.
      // The clamped text color already does; also check the 3:1 clamp itself.
      const fill = clampToContrast(raw, card, AA_UI);
      const fillRatio = contrast(fill, card);
      if (fillRatio == null || fillRatio + 1e-9 < AA_UI) {
        failures.push(`${pack.id}: ${raw} fill ${fill} on --oc-bg-card is ${fillRatio == null ? 'n/a' : fillRatio.toFixed(2)}:1`);
      }
      const letter = inkColor(fill, AA_TEXT);
      const letterRatio = contrast(letter, fill);
      if (letterRatio == null || letterRatio + 1e-9 < AA_TEXT) {
        failures.push(`${pack.id}: letter ${letter} on fill ${fill} is ${letterRatio == null ? 'n/a' : letterRatio.toFixed(2)}:1`);
      }
      void before;
    }
  }
  assert.equal(failures.length, 0, failList(failures));
});

test('status pills and card text tokens meet AA in every built-in pack', () => {
  const { store } = tempStore();
  const failures = [];
  const chipBg = FEED_CSS.match(/--lf-badge-bg:\s*(#[0-9a-f]{6})/i)[1];
  const chipFg = {
    working: FEED_CSS.match(/--lf-orange:\s*(#[0-9a-f]{6})/i)[1],
  };
  for (const pack of store.list().filter(p => p.builtin)) {
    const tok = pack.tokens;
    // Card is a primary reading surface: body, muted, heading, link on the card.
    for (const fg of ['--oc-text', '--oc-text-heading', '--oc-text-muted', '--oc-text-link', '--oc-accent-text']) {
      const r = contrast(tok[fg], tok['--oc-bg-card']);
      if (r == null || r + 1e-9 < AA_TEXT) failures.push(`${pack.id}: ${fg} on --oc-bg-card is ${r == null ? 'n/a' : r.toFixed(2)}:1`);
    }
    // Idle pill: muted text on sunken (not on the translucent hover wash).
    const idle = contrast(tok['--oc-text-muted'], tok['--oc-bg-sunken']);
    if (idle == null || idle + 1e-9 < AA_TEXT) {
      failures.push(`${pack.id}: idle pill --oc-text-muted on --oc-bg-sunken is ${idle == null ? 'n/a' : idle.toFixed(2)}:1`);
    }
    // Working pill: solid dark chip, same in every pack.
    const working = contrast(chipFg.working, chipBg);
    if (working == null || working + 1e-9 < AA_TEXT) {
      failures.push(`${pack.id}: working pill is ${working == null ? 'n/a' : working.toFixed(2)}:1`);
    }
  }
  assert.match(FEED_CSS, /\.lf-state\.is-idle\s*\{[^}]*background:\s*var\(--oc-bg-sunken\)/s);
  assert.doesNotMatch(FEED_CSS, /\.lf-state\.is-idle\s*\{[^}]*--oc-bg-hover/s);
  assert.equal(failures.length, 0, failList(failures));
});

test('clampToContrast leaves a passing color alone and snaps 8-bit hex over the line', () => {
  const already = clampToContrast('#1a1a1a', '#ffffff', AA_TEXT);
  assert.equal(already, toHex('#1a1a1a'));
  const painted = clampToContrast('#eab308', '#ffffff', AA_TEXT);
  assert.ok(contrast(painted, '#ffffff') + 1e-9 >= AA_TEXT);
  assert.notEqual(painted, '#eab308');
  assert.notEqual(painted, '#000000');
});
