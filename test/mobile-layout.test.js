'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const BrainStore = require('../lib/BrainStore');

const ROOT = path.join(__dirname, '..');
const CHROME = ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/local/bin/google-chrome']
  .find(p => fs.existsSync(p));
const USER = 'mobile-audit';
const PASS = 'mobile-audit-pass';
const DOC = 'Phone Check.md';
const NESTED = '03 - Agents/Phone Check.md';
const WIDTHS = [375, 390, 430];
const PAGES = [
  '/swarm',
  '/task-board',
  '/tasks/standing',
  '/brain',
  '/activity',
  '/settings/themes',
  '/agents',
  '/tools',
  '/nodes',
  '/scheduled-tasks',
  '/config',
  '/logs',
  '/debug',
  '/docs',
  '/version',
  '/releases',
  '/spend',
  '/security',
  '/security/vault',
  '/gap-atlas',
  '/lineage',
  '/vault/graph',
  '/sessions',
  '/brain/login',
  '/resolve?alert=notes/example.md',
];

const DOC_BODY = [
  '# Phone check',
  '',
  'This paragraph should wrap on a narrow phone so the rendered view stays readable.',
  '',
  '```js',
  'const veryLongLine = "abcdefghijklmnopqrstuvwxyz0123456789abcdefghijklmnopqrstuvwxyz0123456789";',
  '```',
  '',
  '| Column one | Column two | Column three | Column four |',
  '| --- | --- | --- | --- |',
  '| alpha | beta | gamma | delta |',
  '',
].join('\n');

function seedBrain(dbPath) {
  const store = new BrainStore(dbPath);
  store.putDoc(DOC, DOC_BODY, { updatedBy: 'test' });
  store.putDoc(DOC, DOC_BODY + '\nA second save so history has a version.\n', { updatedBy: 'test' });
  store.putDoc(NESTED, '# Nested\n\nFolder file.\n', { updatedBy: 'test' });
  store.putDoc('05 - Research/Environment.md', '# Environment\n\nRuntime environment for the swarm.\n', { updatedBy: 'test' });
  store.putDoc('02 - Projects/Enterprise Architecture.md', '# Enterprise Architecture\n\nHow the pieces fit together.\n', { updatedBy: 'test' });
  store.putDoc('00 - Home/Scratch.md', '# Scratch\n\nRemember the environment variable before a deploy.\n', { updatedBy: 'test' });
  for (let i = 0; i < 18; i++) {
    store.putDoc(
      '05 - Research/Environment/Note ' + String(i).padStart(2, '0') + '.md',
      '# Environment note ' + i + '\n\nDetails about environment setup ' + i + '.\n',
      { updatedBy: 'test' }
    );
  }
  const starter = path.join(ROOT, 'starter-brain');
  const docs = [];
  const walk = (dir) => {
    for (const name of fs.readdirSync(dir)) {
      const full = path.join(dir, name);
      const stat = fs.statSync(full);
      if (stat.isDirectory()) walk(full);
      else if (name.endsWith('.md')) {
        const rel = path.relative(starter, full).split(path.sep).join('/');
        docs.push({ path: rel, content: fs.readFileSync(full, 'utf8'), updatedBy: 'starter' });
      }
    }
  };
  if (fs.existsSync(starter)) walk(starter);
  if (docs.length) store.bulkImport(docs);
  store.close();
}

function startServer(dbPath, port) {
  const child = spawn(process.execPath, ['index.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(port),
      BIND_HOST: '127.0.0.1',
      BRAIN_DB_PATH: dbPath, OVERCLAW_DATA_DIR: path.join(path.dirname(dbPath), 'data'),
      VAULT_PATH: path.join(path.dirname(dbPath), 'vault'),
      OVERCLAW_ADMIN_USER: USER,
      OVERCLAW_ADMIN_PASS: PASS,
      OPENCLAW_API_TOKEN: '',
      OPENCLAW_GATEWAY_URL: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout.on('data', (buf) => { log += buf.toString(); });
  child.stderr.on('data', (buf) => { log += buf.toString(); });
  child.log = () => log.slice(-2000);
  return child;
}

function overflowScript() {
  const vw = document.documentElement.clientWidth;
  const offenders = [];
  const nodes = document.body.querySelectorAll('*');
  for (const el of nodes) {
    const style = getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden') continue;
    const rect = el.getBoundingClientRect();
    if (rect.width < 1 || rect.height < 1) continue;
    const tooWide = rect.width > vw + 2;
    const sticksOut = rect.right > vw + 2 && rect.left >= -1;
    if (!tooWide && !sticksOut) continue;
    let clipped = false;
    let parent = el.parentElement;
    while (parent && parent !== document.body && parent !== document.documentElement) {
      const ps = getComputedStyle(parent);
      const ox = ps.overflowX;
      if ((ox === 'auto' || ox === 'scroll' || ox === 'hidden' || ox === 'clip') && parent.clientWidth <= vw + 1) {
        clipped = true;
        break;
      }
      parent = parent.parentElement;
    }
    if (clipped) continue;
    const cls = typeof el.className === 'string' ? el.className : (el.getAttribute('class') || '');
    offenders.push({
      tag: el.tagName,
      id: el.id || '',
      cls: String(cls).slice(0, 80),
      w: Math.round(rect.width),
      right: Math.round(rect.right),
    });
    if (offenders.length >= 8) break;
  }
  return { vw, scrollWidth: document.documentElement.scrollWidth, offenders };
}

test('phone widths do not overflow and Brain stacks', { timeout: 300000, skip: !CHROME && 'Chrome is not installed' }, async () => {
  const puppeteer = require('puppeteer-core');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-mobile-'));
  const dbPath = path.join(dir, 'brain.db');
  const settingsPath = path.join(dir, 'data', 'ui-settings.json');
  const settingsBackup = fs.existsSync(settingsPath) ? fs.readFileSync(settingsPath) : null;
  seedBrain(dbPath);
  const port = 20000 + Math.floor(Math.random() * 20000);
  const child = startServer(dbPath, port);
  const base = 'http://127.0.0.1:' + port;
  let browser;
  try {
    await waitForServer(base, child);
    browser = await puppeteer.launch({
      executablePath: CHROME,
      headless: true,
      args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'],
    });
    const page = await browser.newPage();
    page.setDefaultTimeout(20000);
    await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true });
    await page.goto(base + '/brain/login', { waitUntil: 'domcontentloaded' });
    await waitForLogin(page);
    const problems = [];
    for (const width of WIDTHS) {
      await page.setViewport({ width, height: 844, isMobile: true, hasTouch: true });
      for (const route of PAGES) {
        const res = await page.goto(base + route, { waitUntil: 'domcontentloaded' });
        if (!res || res.status() >= 500) {
          problems.push(width + ' ' + route + ' status ' + (res && res.status()));
          continue;
        }
        await settle(page);
        const report = await page.evaluate(overflowScript);
        if (report.offenders.length) problems.push(width + ' ' + route + ' ' + JSON.stringify(report.offenders));
      }
    }
    assert.deepEqual(problems, [], problems.join('\n'));

    await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true });
    await page.goto(base + '/brain', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.bb-file');
    const treeFirst = await page.evaluate(() => ({
      open: document.body.classList.contains('bb-doc-open'),
      tree: getComputedStyle(document.querySelector('.bb-tree')).display,
      main: getComputedStyle(document.querySelector('.bb-main')).display,
    }));
    assert.equal(treeFirst.open, false);
    assert.notEqual(treeFirst.tree, 'none');
    assert.equal(treeFirst.main, 'none');

    const file = await page.evaluateHandle((doc) => {
      return Array.from(document.querySelectorAll('.bb-file')).find(n => n.dataset.path === doc);
    }, DOC);
    await file.evaluate(el => el.scrollIntoView({ block: 'center' }));
    await file.click();
    await page.waitForSelector('#bb-md-input');
    await settle(page);
    const editorShare = await contentShare(page, '#docArea');
    assert.ok(editorShare.ratio >= 0.8, 'editor content ' + editorShare.ratio);
    assert.ok(editorShare.chrome <= 100, 'editor chrome ' + editorShare.chrome);
    assert.equal(editorShare.header, 'none');
    assert.equal(editorShare.nav, 'none');
    await page.click('#docMore');
    const opened = await page.evaluate(() => ({
      open: document.body.classList.contains('bb-doc-open'),
      editing: document.body.classList.contains('bb-editing'),
      path: location.pathname + location.search,
      back: document.getElementById('docBack').getBoundingClientRect().height,
      font: parseFloat(getComputedStyle(document.getElementById('bb-md-input')).fontSize),
      buttons: Array.from(document.querySelectorAll('.bb-actions .bb-btn')).map(el => ({
        text: el.textContent.trim(),
        h: el.getBoundingClientRect().height,
        overflow: el.scrollWidth > el.clientWidth + 1,
      })),
      nav: getComputedStyle(document.querySelector('.oc-bottom-nav')).display,
      bar: document.getElementById('docToolbar').getBoundingClientRect().height,
    }));
    assert.equal(opened.open, true);
    assert.equal(opened.editing, true);
    assert.match(opened.path, /path=/);
    assert.ok(opened.back >= 44, 'Back is ' + opened.back);
    assert.ok(opened.font >= 16, 'editor font ' + opened.font);
    assert.equal(opened.nav, 'none');
    assert.ok(opened.bar <= 56, 'top bar ' + opened.bar);
    assert.deepEqual(opened.buttons.map(b => b.text), ['Preview', 'Save', 'History', 'Delete', 'Focus']);
    for (const button of opened.buttons) {
      assert.ok(button.h >= 44, button.text + ' height ' + button.h);
      assert.equal(button.overflow, false, button.text + ' is truncated');
    }
    const historyLen = await page.evaluate(() => history.length);
    await page.goBack();
    await page.waitForFunction(() => !document.body.classList.contains('bb-doc-open'));
    assert.ok((await page.evaluate(() => history.length)) >= historyLen - 1);

    await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true });
    await page.goto(base + '/brain', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#treeFilter');
    await page.click('#treeFilter');
    await page.waitForFunction(() => document.body.classList.contains('bb-search-open'));
    const searchChrome = await page.evaluate(() => ({
      header: getComputedStyle(document.querySelector('.oc-header')).display,
      stats: getComputedStyle(document.getElementById('statsBar')).display,
      nav: getComputedStyle(document.querySelector('.oc-bottom-nav')).display,
      cancel: document.getElementById('searchCancel').hidden === false,
      font: parseFloat(getComputedStyle(document.getElementById('treeFilter')).fontSize),
    }));
    assert.equal(searchChrome.header, 'none');
    assert.equal(searchChrome.stats, 'none');
    assert.equal(searchChrome.nav, 'none');
    assert.equal(searchChrome.cancel, true);
    assert.ok(searchChrome.font >= 16, 'search font ' + searchChrome.font);
    await page.evaluate(() => {
      const input = document.getElementById('treeFilter');
      input.value = 'Envi';
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await page.waitForSelector('.bb-hit');
    const hitBox = await page.evaluate(() => {
      const hit = document.querySelector('.bb-hit');
      const title = hit.querySelector('.bb-hit-title');
      const folder = hit.querySelector('.bb-hit-path');
      const snip = hit.querySelector('.bb-hit-snip');
      return {
        h: hit.getBoundingClientRect().height,
        mark: title.querySelector('mark') ? title.querySelector('mark').textContent : '',
        path: folder ? folder.textContent : '',
        pathW: folder ? folder.getBoundingClientRect().width : 0,
        pathH: folder ? folder.getBoundingClientRect().height : 0,
        snip: snip ? snip.textContent : '',
        snipW: snip ? snip.getBoundingClientRect().width : 0,
        snipH: snip ? snip.getBoundingClientRect().height : 0,
      };
    });
    assert.ok(hitBox.h >= 44, 'hit height ' + hitBox.h);
    assert.match(hitBox.mark, /envi/i);
    assert.ok(hitBox.path.length > 2, JSON.stringify(hitBox));
    assert.ok(hitBox.pathW > 80 && hitBox.pathH >= 12, JSON.stringify(hitBox));
    assert.ok(hitBox.snip.length > 2, JSON.stringify(hitBox));
    assert.ok(hitBox.snipW > 80 && hitBox.snipH >= 12, JSON.stringify(hitBox));
    await page.evaluate(() => { document.getElementById('treeBody').scrollTop = 320; });
    const beforeScroll = await page.evaluate(() => document.getElementById('treeBody').scrollTop);
    assert.ok(beforeScroll > 200, 'scroll ' + beforeScroll);
    await page.evaluate(() => document.querySelectorAll('.bb-hit')[3].click());
    await page.waitForSelector('#bb-md-input');
    await page.click('#docBack');
    await page.waitForFunction((expected) => {
      const body = document.getElementById('treeBody');
      return document.body.classList.contains('bb-search-open')
        && document.getElementById('treeFilter').value === 'Envi'
        && body
        && Math.abs(body.scrollTop - expected) < 40;
    }, {}, beforeScroll);

    await setVisualViewportHeight(page, 450);
    await settle(page);
    const area = await page.evaluate(() => {
      const el = document.getElementById('treeBody');
      const rect = el.getBoundingClientRect();
      const vv = window.visualViewport.height;
      return { h: rect.height, vv, ratio: rect.height / vv };
    });
    assert.ok(Math.abs(area.vv - 450) < 2, JSON.stringify(area));
    assert.ok(area.ratio >= 0.6, JSON.stringify(area));
    const searchOverflow = await page.evaluate(overflowScript);
    assert.deepEqual(searchOverflow.offenders, [], JSON.stringify(searchOverflow.offenders));
    await page.evaluate(() => {
      const input = document.getElementById('treeFilter');
      input.value = 'zzzz-no-such-doc';
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await page.waitForSelector('.bb-search-empty');
    const empty = await page.evaluate(() => {
      const el = document.querySelector('.bb-search-empty');
      const rect = el.getBoundingClientRect();
      const vv = window.visualViewport.height;
      return { top: rect.top, bottom: rect.bottom, vv, text: el.textContent };
    });
    assert.match(empty.text, /No matches for zzzz-no-such-doc/);
    assert.equal(empty.text.includes('\u2014') || empty.text.includes('\u2013'), false);
    assert.ok(empty.top >= 0 && empty.top < empty.vv * 0.45, JSON.stringify(empty));
    assert.ok(empty.bottom <= empty.vv + 1, JSON.stringify(empty));
    await setVisualViewportHeight(page, null);
    await page.click('#filterClear');
    await page.waitForFunction(() => document.body.textContent.includes('Recent searches'));
    const home = await page.evaluate(() => document.getElementById('treeBody').textContent);
    assert.match(home, /Recently opened/);
    assert.equal(home.includes('\u2014') || home.includes('\u2013'), false);
    await page.click('#searchCancel');
    await page.waitForFunction(() => !document.body.classList.contains('bb-search-open'));
    assert.notEqual(await page.evaluate(() => getComputedStyle(document.querySelector('.oc-header')).display), 'none');

    await page.goto(base + '/brain?path=' + encodeURIComponent(DOC), { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#bb-md-input');
    assert.equal(await page.evaluate(() => document.body.classList.contains('bb-doc-open')), true);
    await page.click('#docMore');
    await page.click('#modeBtn');
    await page.waitForSelector('#bb-preview:not([hidden])');
    await settle(page);
    const previewShare = await contentShare(page, '#docArea');
    assert.ok(previewShare.ratio >= 0.8, 'doc view content ' + previewShare.ratio);
    const preview = await page.evaluate(() => {
      const box = document.getElementById('bb-preview');
      const pre = box.querySelector('pre');
      const table = box.querySelector('table');
      const scroll = table && table.parentElement;
      const cell = table && table.querySelector('th, td');
      return {
        editing: document.body.classList.contains('bb-editing'),
        label: document.getElementById('modeBtn').textContent.trim(),
        pre: pre ? getComputedStyle(pre).overflowX : '',
        preWhite: pre ? getComputedStyle(pre).whiteSpace : '',
        tableScroll: !!(scroll && scroll.classList.contains('bb-table-scroll')),
        tableOverflow: scroll ? getComputedStyle(scroll).overflowX : '',
        cellMin: cell ? parseFloat(getComputedStyle(cell).minWidth) : 0,
        cellBreak: cell ? getComputedStyle(cell).wordBreak : '',
        wider: !!(scroll && scroll.scrollWidth > scroll.clientWidth + 1),
        wraps: getComputedStyle(box).overflowWrap,
      };
    });
    assert.equal(preview.editing, false);
    assert.equal(preview.label, 'Edit');
    assert.ok(preview.pre === 'auto' || preview.pre === 'scroll', preview.pre);
    assert.equal(preview.tableScroll, true);
    assert.ok(preview.tableOverflow === 'auto' || preview.tableOverflow === 'scroll', preview.tableOverflow);
    assert.ok(preview.cellMin >= 128, 'column min ' + preview.cellMin);
    assert.equal(preview.cellBreak, 'normal');
    assert.equal(preview.wider, true);
    assert.ok(preview.wraps === 'anywhere' || preview.wraps === 'break-word');

    await page.goto(base + '/brain/history?path=' + encodeURIComponent(DOC), { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.bh-ver');
    await settle(page);
    assert.equal(await page.evaluate(() => document.body.classList.contains('bh-ver-open')), false);
    const listShare = await contentShare(page, '#verList');
    assert.ok(listShare.ratio >= 0.8, 'history list content ' + listShare.ratio);
    assert.equal(listShare.header, 'none');
    assert.equal(listShare.nav, 'none');
    assert.ok(listShare.chrome <= 100, 'history chrome ' + listShare.chrome);
    await page.click('.bh-ver');
    await page.waitForFunction(() => document.body.classList.contains('bh-ver-open'));
    await page.waitForSelector('#histMore', { visible: true });
    await settle(page);
    const verShare = await contentShare(page, '#panelContent');
    assert.ok(verShare.ratio >= 0.8, 'history version content ' + verShare.ratio);
    assert.ok(verShare.chrome <= 100, 'version chrome ' + verShare.chrome);
    await page.click('#histMore');
    await page.click('#tabPreview');
    await page.waitForSelector('#panelContent table');
    const histTable = await page.evaluate(() => {
      const table = document.querySelector('#panelContent table');
      const scroll = table.parentElement;
      const cell = table.querySelector('th, td');
      return {
        scroll: !!(scroll && scroll.classList.contains('bh-table-scroll')),
        overflow: scroll ? getComputedStyle(scroll).overflowX : '',
        cellMin: cell ? parseFloat(getComputedStyle(cell).minWidth) : 0,
        wider: !!(scroll && scroll.scrollWidth > scroll.clientWidth + 1),
      };
    });
    assert.equal(histTable.scroll, true);
    assert.ok(histTable.overflow === 'auto' || histTable.overflow === 'scroll');
    assert.ok(histTable.cellMin >= 128, 'history column ' + histTable.cellMin);
    assert.equal(histTable.wider, true);
    const hist = await page.evaluate(overflowScript);
    assert.deepEqual(hist.offenders, [], JSON.stringify(hist.offenders));
    await page.click('#verBack');
    await page.waitForFunction(() => !document.body.classList.contains('bh-ver-open'));

    const shotDir = '/opt/cursor/artifacts/brain-focus';
    const searchShotDir = '/opt/cursor/artifacts/brain-search';
    fs.mkdirSync(shotDir, { recursive: true });
    fs.mkdirSync(searchShotDir, { recursive: true });
    for (const theme of ['matrix', 'usa', 'neutral']) {
      await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
      await switchTheme(page, theme);
      if (theme === 'matrix' || theme === 'usa') {
        await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true, deviceScaleFactor: 1 });
        await page.goto(base + '/brain', { waitUntil: 'domcontentloaded' });
        await page.waitForSelector('#treeFilter');
        await page.evaluate(() => {
          localStorage.setItem('oc-brain-recent-searches', JSON.stringify(['Envi', 'task']));
          localStorage.setItem('oc-brain-recent-docs', JSON.stringify([{ path: 'Phone Check.md', title: 'Phone Check' }]));
        });
        await page.click('#treeFilter');
        await page.waitForFunction(() => document.body.classList.contains('bb-search-open'));
        await page.waitForFunction(() => /recent searches/i.test(document.body.textContent));
        await settle(page);
        await page.screenshot({ path: path.join(searchShotDir, theme + '-search-empty.png') });
        await page.evaluate(() => {
          const input = document.getElementById('treeFilter');
          input.value = 'Envi';
          input.dispatchEvent(new Event('input', { bubbles: true }));
        });
        await page.waitForSelector('.bb-hit');
        await settle(page);
        await page.screenshot({ path: path.join(searchShotDir, theme + '-search-results.png') });
        await setVisualViewportHeight(page, 450);
        await settle(page);
        await page.evaluate(() => {
          const band = document.createElement('div');
          band.id = 'oc-kb-shot';
          band.setAttribute('aria-hidden', 'true');
          band.style.cssText = 'position:fixed;left:0;right:0;top:450px;bottom:0;z-index:200;background:#1c1c1e;display:flex;flex-direction:column;justify-content:flex-end;gap:8px;padding:12px 6px 28px;box-sizing:border-box;';
          for (let row = 0; row < 3; row++) {
            const line = document.createElement('div');
            line.style.cssText = 'display:flex;gap:6px;justify-content:center;';
            for (let key = 0; key < 10; key++) {
              const k = document.createElement('div');
              k.style.cssText = 'width:28px;height:36px;border-radius:6px;background:#3a3a3c;';
              line.appendChild(k);
            }
            band.appendChild(line);
          }
          document.body.appendChild(band);
        });
        await settle(page);
        await page.screenshot({ path: path.join(searchShotDir, theme + '-search-keyboard.png') });
        await page.evaluate(() => {
          const band = document.getElementById('oc-kb-shot');
          if (band) band.remove();
        });
        await setVisualViewportHeight(page, null);
        await page.click('#searchCancel');
        await page.waitForFunction(() => !document.body.classList.contains('bb-search-open'));
        await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
      }
      await page.goto(base + '/brain?path=' + encodeURIComponent(DOC), { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('#bb-md-input');
      await settle(page);
      const themeEditor = await contentShare(page, '#docArea');
      assert.ok(themeEditor.ratio >= 0.8, theme + ' editor ' + themeEditor.ratio);
      assert.equal(themeEditor.header, 'none');
      await page.screenshot({ path: path.join(shotDir, theme + '-editor.png') });
      await page.click('#docMore');
      await page.click('#modeBtn');
      await page.waitForSelector('#bb-preview:not([hidden])');
      await settle(page);
      const themeDoc = await contentShare(page, '#docArea');
      assert.ok(themeDoc.ratio >= 0.8, theme + ' doc ' + themeDoc.ratio);
      await page.screenshot({ path: path.join(shotDir, theme + '-doc.png') });
      await page.click('#docMore');
      await page.click('#modeBtn');
      await page.waitForSelector('#bb-md-input');
      await page.setViewport({ width: 390, height: 500, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
      await page.focus('#bb-md-input');
      await page.keyboard.type('Line above the keyboard. ');
      await settle(page);
      const keyboard = await page.evaluate(() => {
        const save = document.getElementById('docSavebar');
        const input = document.getElementById('bb-md-input');
        const saveRect = save.getBoundingClientRect();
        const inputRect = input.getBoundingClientRect();
        const vh = window.innerHeight;
        const visible = Math.min(inputRect.bottom, vh) - Math.max(inputRect.top, 0);
        return {
          vh,
          saveTop: saveRect.top,
          saveBottom: saveRect.bottom,
          saveDisplay: getComputedStyle(save).display,
          visible,
          vv: window.visualViewport ? window.visualViewport.height : vh,
        };
      });
      assert.equal(keyboard.saveDisplay, 'flex');
      assert.ok(keyboard.saveBottom <= keyboard.vh + 2, 'save below viewport ' + keyboard.saveBottom);
      assert.ok(keyboard.saveTop >= keyboard.vh - 80, 'save not pinned ' + keyboard.saveTop);
      assert.ok(keyboard.visible >= 300, 'editor visible ' + keyboard.visible);
      await page.screenshot({ path: path.join(shotDir, theme + '-editor-keyboard.png') });
      await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
      await page.goto(base + '/brain/history?path=' + encodeURIComponent(DOC), { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('.bh-ver');
      await page.click('.bh-ver');
      await page.waitForFunction(() => document.body.classList.contains('bh-ver-open'));
      await page.waitForSelector('#histMore', { visible: true });
      await page.click('#histMore');
      await page.click('#tabPreview');
      await page.waitForSelector('#panelContent table');
      await settle(page);
      const themeHist = await contentShare(page, '#panelContent');
      assert.ok(themeHist.ratio >= 0.8, theme + ' history ' + themeHist.ratio);
      assert.equal(themeHist.header, 'none');
      await page.screenshot({ path: path.join(shotDir, theme + '-history.png') });
    }

    for (const theme of ['usa', 'neutral', 'matrix']) {
      await page.evaluate(async (id) => {
        const r = await fetch('/api/themes/active', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id }),
        });
        if (!r.ok) throw new Error('theme switch failed');
      }, theme);
      for (const route of ['/swarm', '/task-board', '/tasks/standing', '/brain', '/activity', '/settings/themes']) {
        await page.goto(base + route, { waitUntil: 'domcontentloaded' });
        await settle(page);
        const report = await page.evaluate(overflowScript);
        assert.deepEqual(report.offenders, [], theme + ' ' + route + ' ' + JSON.stringify(report.offenders));
      }
    }

    await page.setViewport({ width: 1280, height: 800, isMobile: false, hasTouch: false });
    await switchTheme(page, 'matrix');
    await page.goto(base + '/brain?path=' + encodeURIComponent(DOC), { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#saveBtn', { visible: true });
    const desktop = await page.evaluate(() => ({
      header: getComputedStyle(document.querySelector('.oc-header')).display,
      more: getComputedStyle(document.getElementById('docMore')).display,
      tree: getComputedStyle(document.querySelector('.bb-tree')).display,
      main: getComputedStyle(document.querySelector('.bb-main')).display,
      open: document.body.classList.contains('bb-doc-open'),
      savebar: getComputedStyle(document.getElementById('docSavebar')).display,
      labels: Array.from(document.querySelectorAll('.bb-actions .bb-btn'))
        .filter(el => getComputedStyle(el).display !== 'none')
        .map(el => el.textContent.trim()),
    }));
    assert.notEqual(desktop.header, 'none');
    assert.equal(desktop.more, 'none');
    assert.equal(desktop.open, false);
    assert.notEqual(desktop.tree, 'none');
    assert.notEqual(desktop.main, 'none');
    assert.equal(desktop.savebar, 'none');
    assert.ok(desktop.labels.includes('Save'));
    assert.ok(desktop.labels.includes('History'));
    assert.ok(desktop.labels.includes('Delete'));
    assert.equal(desktop.labels.includes('Focus'), false);
    await page.goto(base + '/brain', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#treeFilter');
    await page.focus('#treeFilter');
    assert.equal(await page.evaluate(() => document.body.classList.contains('bb-search-open')), false);
    await page.evaluate(() => {
      const input = document.getElementById('treeFilter');
      input.value = 'Envi';
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await page.waitForSelector('.bb-hit');
    const deskSearch = await page.evaluate(() => ({
      search: document.body.classList.contains('bb-search-open'),
      header: getComputedStyle(document.querySelector('.oc-header')).display,
      cancel: document.getElementById('searchCancel').hidden,
      title: document.querySelector('.bb-hit-title') ? document.querySelector('.bb-hit-title').textContent : '',
      tree: document.querySelector('.bb-tree').getBoundingClientRect().width,
      main: getComputedStyle(document.querySelector('.bb-main')).display,
    }));
    assert.equal(deskSearch.search, false);
    assert.notEqual(deskSearch.header, 'none');
    assert.equal(deskSearch.cancel, true);
    assert.match(deskSearch.title, /envi/i);
    assert.ok(deskSearch.tree < 500, 'tree width ' + deskSearch.tree);
    assert.notEqual(deskSearch.main, 'none');
    await page.goto(base + '/brain/history?path=' + encodeURIComponent(DOC), { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.bh-ver');
    const desktopHist = await page.evaluate(() => ({
      more: getComputedStyle(document.getElementById('histListMore')).display,
      header: getComputedStyle(document.querySelector('.oc-header')).display,
      tabs: getComputedStyle(document.getElementById('tabDiff')).display,
    }));
    assert.equal(desktopHist.more, 'none');
    assert.notEqual(desktopHist.header, 'none');
  } catch (err) {
    err.message += '\nserver log:\n' + child.log();
    throw err;
  } finally {
    if (browser) await browser.close().catch(() => {});
    child.kill('SIGTERM');
    if (settingsBackup) fs.writeFileSync(settingsPath, settingsBackup);
    else if (fs.existsSync(settingsPath)) fs.unlinkSync(settingsPath);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

async function waitForServer(base, child) {
  const start = Date.now();
  while (Date.now() - start < 15000) {
    if (child.exitCode != null) throw new Error('server exited\n' + child.log());
    try {
      const r = await fetch(base + '/status');
      if (r.ok) return;
    } catch { /* not up yet */ }
    await new Promise(resolve => setTimeout(resolve, 150));
  }
  throw new Error('server did not start\n' + child.log());
}

async function waitForLogin(page) {
  const start = Date.now();
  while (Date.now() - start < 15000) {
    const ok = await page.evaluate(async (body) => {
      const r = await fetch('/auth/login', {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      return r.ok;
    }, { username: USER, password: PASS });
    if (ok) return;
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  throw new Error('login was not accepted');
}

async function setVisualViewportHeight(page, height) {
  const ok = await page.evaluate((next) => {
    const vv = window.visualViewport;
    if (!vv) return false;
    if (!window.__ocVvGetters) {
      const proto = Object.getPrototypeOf(vv);
      const hDesc = Object.getOwnPropertyDescriptor(proto, 'height');
      const tDesc = Object.getOwnPropertyDescriptor(proto, 'offsetTop');
      if (!hDesc || typeof hDesc.get !== 'function') return false;
      window.__ocVvGetters = {
        height: hDesc.get.bind(vv),
        offsetTop: tDesc && typeof tDesc.get === 'function' ? tDesc.get.bind(vv) : () => 0,
      };
    }
    Object.defineProperty(vv, 'height', {
      configurable: true,
      get: () => (next == null ? window.__ocVvGetters.height() : next),
    });
    Object.defineProperty(vv, 'offsetTop', {
      configurable: true,
      get: () => (next == null ? window.__ocVvGetters.offsetTop() : 0),
    });
    vv.dispatchEvent(new Event('resize'));
    return true;
  }, height);
  if (!ok) throw new Error('could not resize visualViewport');
}

async function contentShare(page, selector) {
  return page.evaluate((sel) => {
    const el = document.querySelector(sel);
    const rect = el.getBoundingClientRect();
    const vh = window.innerHeight;
    const header = document.querySelector('.oc-header');
    const nav = document.querySelector('.oc-bottom-nav');
    const shown = (node) => {
      if (!node) return false;
      const style = getComputedStyle(node);
      if (style.display === 'none' || style.visibility === 'hidden') return false;
      return node.getBoundingClientRect().height > 1;
    };
    const bars = [document.getElementById('docToolbar'), document.getElementById('docSavebar'), document.querySelector('.bh-topbar'), document.querySelector('.bh-ptoolbar')];
    let chrome = 0;
    for (const bar of bars) {
      if (shown(bar)) chrome += bar.getBoundingClientRect().height;
    }
    return {
      ratio: rect.height / vh,
      height: Math.round(rect.height),
      vh,
      chrome: Math.round(chrome),
      header: header ? getComputedStyle(header).display : '',
      nav: nav ? getComputedStyle(nav).display : '',
    };
  }, selector);
}

async function switchTheme(page, id) {
  await page.evaluate(async (themeId) => {
    const r = await fetch('/api/themes/active', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: themeId }),
    });
    if (!r.ok) throw new Error('theme switch failed');
  }, id);
}

async function settle(page) {
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await new Promise(resolve => setTimeout(resolve, 150));
}
