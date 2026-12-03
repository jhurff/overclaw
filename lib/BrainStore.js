'use strict';

/**
 * BrainStore.js
 *
 * Centralized document database for the AI Brain.
 * Replaces the Git/vault-sync distributed model.
 *
 * Storage: SQLite (better-sqlite3) — single brain.db file
 * Features:
 *   - ACID transactional writes
 *   - Full version history (full snapshot per write)
 *   - FTS5 full-text search across all documents
 *   - Hierarchical path structure (MD files, browsable)
 *
 * All paths are relative to vault root, e.g.:
 *   "03 - Agents/Coordination/Task Board.md"
 */

const Database = require('better-sqlite3');
const path     = require('path');
const fs       = require('fs');
const { canonicalAgent } = require('./agents');

// ---------------------------------------------------------------------------
// Schema DDL
// ---------------------------------------------------------------------------

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS documents (
  path        TEXT    PRIMARY KEY,
  content     TEXT    NOT NULL DEFAULT '',
  metadata    TEXT,                         -- JSON frontmatter/tags
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL,
  updated_by  TEXT,
  updated_by_raw TEXT,
  size_bytes  INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS document_versions (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  path        TEXT    NOT NULL,
  version     INTEGER NOT NULL,
  content     TEXT    NOT NULL,
  saved_at    INTEGER NOT NULL,
  saved_by    TEXT,
  saved_by_raw TEXT,
  change_note TEXT,
  UNIQUE(path, version)
);

CREATE INDEX IF NOT EXISTS idx_dv_path    ON document_versions(path);
CREATE INDEX IF NOT EXISTS idx_dv_recent  ON document_versions(saved_at DESC);

CREATE TABLE IF NOT EXISTS users (
  id          TEXT    PRIMARY KEY,          -- uuid or slug
  username    TEXT    NOT NULL UNIQUE,
  password_hash TEXT  NOT NULL,
  role        TEXT    NOT NULL DEFAULT 'viewer',  -- 'admin' | 'editor' | 'viewer'
  created_at  INTEGER NOT NULL,
  last_login  INTEGER
);

CREATE TABLE IF NOT EXISTS user_sessions (
  token       TEXT    PRIMARY KEY,
  user_id     TEXT    NOT NULL REFERENCES users(id),
  created_at  INTEGER NOT NULL,
  expires_at  INTEGER NOT NULL,
  ip          TEXT
);

CREATE INDEX IF NOT EXISTS idx_us_user    ON user_sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_us_expiry  ON user_sessions(expires_at);

-- FTS5 full-text search (content= keeps content in documents table only)
CREATE VIRTUAL TABLE IF NOT EXISTS documents_fts USING fts5(
  path,
  content,
  content=documents,
  content_rowid=rowid,
  tokenize='unicode61'
);

-- Brain activity log (reads + writes per agent)
CREATE TABLE IF NOT EXISTS brain_activity (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  agent       TEXT    NOT NULL,
  op          TEXT    NOT NULL,   -- 'read' | 'write' | 'search' | 'list'
  path        TEXT,               -- doc path if applicable
  ok          INTEGER NOT NULL DEFAULT 1,  -- 1=success, 0=error
  ts          INTEGER NOT NULL,
  agent_raw   TEXT
);
CREATE INDEX IF NOT EXISTS idx_ba_agent_ts ON brain_activity(agent, ts DESC);
CREATE INDEX IF NOT EXISTS idx_ba_ts       ON brain_activity(ts DESC);

-- UI preferences (active theme and similar). Values are plain strings.
CREATE TABLE IF NOT EXISTS app_settings (
  key         TEXT    PRIMARY KEY,
  value       TEXT    NOT NULL,
  updated_at  INTEGER NOT NULL
);

-- Triggers to keep FTS in sync
CREATE TRIGGER IF NOT EXISTS fts_after_insert AFTER INSERT ON documents BEGIN
  INSERT INTO documents_fts(rowid, path, content) VALUES (new.rowid, new.path, new.content);
END;

CREATE TRIGGER IF NOT EXISTS fts_after_update AFTER UPDATE ON documents BEGIN
  INSERT INTO documents_fts(documents_fts, rowid, path, content) VALUES ('delete', old.rowid, old.path, old.content);
  INSERT INTO documents_fts(rowid, path, content) VALUES (new.rowid, new.path, new.content);
END;

CREATE TRIGGER IF NOT EXISTS fts_after_delete AFTER DELETE ON documents BEGIN
  INSERT INTO documents_fts(documents_fts, rowid, path, content) VALUES ('delete', old.rowid, old.path, old.content);
END;
`;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Extract YAML/markdown frontmatter as a plain object (best-effort, no deps) */
function parseFrontmatter(content) {
  if (!content || !content.startsWith('---')) return {};
  const end = content.indexOf('\n---', 3);
  if (end === -1) return {};
  const block = content.slice(4, end);
  const meta = {};
  for (const line of block.split('\n')) {
    const colon = line.indexOf(':');
    if (colon === -1) continue;
    const key = line.slice(0, colon).trim();
    const val = line.slice(colon + 1).trim().replace(/^["']|["']$/g, '');
    if (key) meta[key] = val;
  }
  return meta;
}

/** Normalise path: strip leading slash, normalise separators */
function normPath(p) {
  return path.normalize(p).replace(/^\/+/, '').replace(/\\/g, '/');
}

/** Return parent directory path for a doc path */
function parentDir(p) {
  const idx = p.lastIndexOf('/');
  return idx === -1 ? '' : p.slice(0, idx);
}

const SEARCH_TOKEN = /[\p{L}\p{N}_]{1,64}/gu;

function clampSearchLimit(value, fallback) {
  const n = parseInt(value, 10);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(50, n);
}

function clampSearchOffset(value) {
  const n = parseInt(value, 10);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return n;
}

/**
 * Turn arbitrary user text into a safe FTS5 prefix query.
 * Quotes, column filters, and boolean operators are not passed through.
 */
function ftsPrefixQuery(raw) {
  const seen = new Set();
  const tokens = [];
  const matches = String(raw || '').match(SEARCH_TOKEN) || [];
  for (const token of matches) {
    const key = token.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    tokens.push(token);
    if (tokens.length >= 8) break;
  }
  const fts = tokens.map(token => `"${token.replace(/"/g, '""')}"*`).join(' ');
  return { tokens, fts };
}

function pathWords(value) {
  return String(value || '').toLowerCase().split(/[^\p{L}\p{N}_]+/u).filter(Boolean);
}

function wordsHit(words, tokens) {
  return tokens.some(token => words.some(word => word.startsWith(token.toLowerCase())));
}

/** 0 title, 1 folder path, 2 content only. */
function matchTier(docPath, tokens) {
  const file = String(docPath || '').split('/').pop().replace(/\.md$/i, '');
  if (wordsHit(pathWords(file), tokens)) return 0;
  if (wordsHit(pathWords(docPath), tokens)) return 1;
  return 2;
}

function escapeHtmlText(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function prefixAt(haystack, token, start) {
  const needle = token.toLowerCase();
  let from = start || 0;
  while (from < haystack.length) {
    const at = haystack.indexOf(needle, from);
    if (at === -1) return -1;
    const prev = at === 0 ? '' : haystack[at - 1];
    if (!prev || !/[\p{L}\p{N}_]/u.test(prev)) return at;
    from = at + 1;
  }
  return -1;
}

function snippetAround(content, tokens) {
  const text = String(content || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) return '';
  const lower = text.toLowerCase();
  const hits = [];
  for (const token of tokens) {
    let from = 0;
    while (from < lower.length) {
      const found = prefixAt(lower, token, from);
      if (found === -1) break;
      hits.push(found);
      from = found + token.length;
    }
  }
  hits.sort((a, b) => a - b);
  let at = hits.length ? hits[0] : -1;
  const later = hits.find(index => index >= 24);
  if (later != null) at = later;
  let start = 0;
  let end = Math.min(text.length, 140);
  if (at !== -1) {
    start = Math.max(0, at - 48);
    end = Math.min(text.length, at + 90);
    if (start > 0) {
      const space = text.indexOf(' ', start);
      if (space !== -1 && space < start + 24) start = space + 1;
    }
  }
  const slice = text.slice(start, end);
  const pattern = tokens
    .map(token => token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('|');
  const html = escapeHtmlText(slice).replace(new RegExp('(' + pattern + ')', 'ig'), '<mark>$1</mark>');
  return (start > 0 ? '...' : '') + html + (end < text.length ? '...' : '');
}

// ---------------------------------------------------------------------------
// BrainStore class
// ---------------------------------------------------------------------------

class BrainStore {
  /**
   * @param {string} dbPath  Absolute path to brain.db file
   */
  constructor(dbPath) {
    if (!dbPath) throw new Error('BrainStore: dbPath required');
    const dir = path.dirname(dbPath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

    this.db     = new Database(dbPath);
    this.dbPath = dbPath;
    this._applySchema();

    // Prepared statements cache
    this._stmts = {};
    this._graphCache = null;
    this._graphCacheAt = 0;
  }

  _invalidateGraphCache() {
    this._graphCache = null;
    this._graphCacheAt = 0;
  }

  // ── Schema ──────────────────────────────────────────────────────────────

  _applySchema() {
    this.db.exec(SCHEMA);
    this._ensureColumn('documents', 'updated_by_raw', 'TEXT');
    this._ensureColumn('document_versions', 'saved_by_raw', 'TEXT');
    this._ensureColumn('brain_activity', 'agent_raw', 'TEXT');
    this._canonicalizeAgentNames();
  }

  _ensureColumn(table, column, decl) {
    const cols = this.db.prepare(`PRAGMA table_info(${table})`).all();
    if (!cols.some(c => c.name === column)) {
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${decl}`);
    }
  }

  /**
   * One-time (and idempotent) rewrite of "Name · Title" attribution to the
   * bare registry name. The original string is kept in the matching *_raw
   * column when it differs.
   */
  _canonicalizeAgentNames() {
    const fix = (table, idCol, col, rawCol) => {
      const rows = this.db.prepare(`SELECT ${idCol} AS id, ${col} AS v, ${rawCol} AS raw FROM ${table}`).all();
      const upd = this.db.prepare(`UPDATE ${table} SET ${col} = ?, ${rawCol} = ? WHERE ${idCol} = ?`);
      const tx = this.db.transaction(() => {
        for (const r of rows) {
          if (r.v == null || r.v === '') continue;
          const can = canonicalAgent(r.v);
          if (can === r.v) continue;
          upd.run(can, r.raw != null && r.raw !== '' ? r.raw : r.v, r.id);
        }
      });
      tx();
    };
    fix('brain_activity', 'id', 'agent', 'agent_raw');
    fix('document_versions', 'id', 'saved_by', 'saved_by_raw');
    // documents is keyed by path
    const docs = this.db.prepare('SELECT path, updated_by AS v, updated_by_raw AS raw FROM documents').all();
    const updDoc = this.db.prepare('UPDATE documents SET updated_by = ?, updated_by_raw = ? WHERE path = ?');
    this.db.transaction(() => {
      for (const r of docs) {
        if (r.v == null || r.v === '') continue;
        const can = canonicalAgent(r.v);
        if (can === r.v) continue;
        updDoc.run(can, r.raw != null && r.raw !== '' ? r.raw : r.v, r.path);
      }
    })();
  }

  /** Canonical name plus the original string when they differ. */
  _actor(raw) {
    const original = String(raw == null ? '' : raw).trim() || 'unknown';
    const name = canonicalAgent(original);
    return { name, raw: name === original ? null : original };
  }

  // ── Statement cache ──────────────────────────────────────────────────────

  _stmt(key, sql) {
    if (!this._stmts[key]) this._stmts[key] = this.db.prepare(sql);
    return this._stmts[key];
  }

  // ── Documents ────────────────────────────────────────────────────────────

  /**
   * Read a document by path.
   * Returns { path, content, metadata, created_at, updated_at, updated_by, size_bytes }
   * or null if not found.
   */
  getDoc(docPath) {
    const p = normPath(docPath);
    const row = this._stmt('getDoc',
      'SELECT * FROM documents WHERE path = ?'
    ).get(p);
    if (!row) return null;
    if (row.metadata) {
      try { row.metadata = JSON.parse(row.metadata); } catch { row.metadata = {}; }
    }
    return row;
  }

  /**
   * Write (create or update) a document.
   * Automatically saves old version before overwriting.
   * Returns { created: bool, version: number }
   */
  putDoc(docPath, content, { updatedBy = 'unknown', changeNote = null } = {}) {
    const p     = normPath(docPath);
    const now   = Date.now();
    const meta  = parseFrontmatter(content);
    const bytes = Buffer.byteLength(content, 'utf8');
    const actor = this._actor(updatedBy);
    updatedBy = actor.name;

    const result = this.db.transaction(() => {
      const existing = this._stmt('getDocForPut',
        'SELECT content FROM documents WHERE path = ?'
      ).get(p);

      if (existing) {
        // Get current max version, snapshot old content at maxVersion+1
        const vrow = this._stmt('maxVersion',
          'SELECT COALESCE(MAX(version), 0) AS v FROM document_versions WHERE path = ?'
        ).get(p);
        const snapVersion = vrow.v + 1;

        this._stmt('insertVersion',
          `INSERT INTO document_versions(path, version, content, saved_at, saved_by, saved_by_raw, change_note)
           VALUES (?, ?, ?, ?, ?, ?, ?)`
        ).run(p, snapVersion, existing.content, now, updatedBy, actor.raw, changeNote);

        this._stmt('updateDoc',
          `UPDATE documents SET content=?, metadata=?, updated_at=?, updated_by=?, updated_by_raw=?, size_bytes=?
           WHERE path=?`
        ).run(content, JSON.stringify(meta), now, updatedBy, actor.raw, bytes, p);

        return { created: false, version: snapVersion + 1 };
      } else {
        // New document — insert doc row AND write version 1 to history
        this._stmt('insertDoc',
          `INSERT INTO documents(path, content, metadata, created_at, updated_at, updated_by, updated_by_raw, size_bytes)
           VALUES (?,?,?,?,?,?,?,?)`
        ).run(p, content, JSON.stringify(meta), now, now, updatedBy, actor.raw, bytes);

        this._stmt('insertVersionNew',
          `INSERT INTO document_versions(path, version, content, saved_at, saved_by, saved_by_raw, change_note)
           VALUES (?, 1, ?, ?, ?, ?, ?)`
        ).run(p, content, now, updatedBy, actor.raw, changeNote || 'Initial version');

        return { created: true, version: 1 };
      }
    })();
    this._invalidateGraphCache();
    return result;
  }

  /**
   * Delete a document (and its version history).
   */
  deleteDoc(docPath) {
    const p = normPath(docPath);
    const result = this.db.transaction(() => {
      this._stmt('deleteVersions',
        'DELETE FROM document_versions WHERE path = ?'
      ).run(p);
      const res = this._stmt('deleteDoc2',
        'DELETE FROM documents WHERE path = ?'
      ).run(p);
      return { deleted: res.changes > 0 };
    })();
    this._invalidateGraphCache();
    return result;
  }

  /**
   * Move/rename a document.
   */
  moveDoc(oldPath, newPath, { updatedBy = 'unknown' } = {}) {
    const op  = normPath(oldPath);
    const np  = normPath(newPath);
    const now = Date.now();
    const actor = this._actor(updatedBy);
    updatedBy = actor.name;
    const result = this.db.transaction(() => {
      const doc = this._stmt('getDocMove',
        'SELECT * FROM documents WHERE path = ?'
      ).get(op);
      if (!doc) throw new Error(`Document not found: ${op}`);

      // Insert at new path
      this._stmt('insertDocMove',
        `INSERT OR REPLACE INTO documents(path, content, metadata, created_at, updated_at, updated_by, updated_by_raw, size_bytes)
         VALUES (?,?,?,?,?,?,?,?)`
      ).run(np, doc.content, doc.metadata, doc.created_at, now, updatedBy, actor.raw, doc.size_bytes);

      // Move version history
      this._stmt('moveVersions',
        'UPDATE document_versions SET path = ? WHERE path = ?'
      ).run(np, op);

      // Delete old
      this._stmt('deleteOldDoc',
        'DELETE FROM documents WHERE path = ?'
      ).run(op);

      return { moved: true, from: op, to: np };
    })();
    this._invalidateGraphCache();
    return result;
  }

  // ── Directory listing ────────────────────────────────────────────────────

  /**
   * List all documents under a directory prefix.
   * dir = '' means root (all documents).
   * Returns array of { path, updated_at, updated_by, size_bytes }
   */
  listDir(dir = '', { recursive = false } = {}) {
    const prefix = dir ? normPath(dir) + '/' : '';
    const rows = this._stmt('listDir',
      `SELECT path, updated_at, updated_by, size_bytes
       FROM documents
       WHERE path LIKE ? ESCAPE '\\'
       ORDER BY path ASC`
    ).all(prefix.replace(/[%_\\]/g, '\\$&') + '%');

    if (recursive) return rows;

    // Non-recursive: return direct children only (files) + virtual dir entries
    const seen = new Set();
    const result = [];
    for (const row of rows) {
      const rel = row.path.slice(prefix.length);
      const slash = rel.indexOf('/');
      if (slash === -1) {
        // Direct file child
        result.push({ ...row, type: 'file', name: rel });
      } else {
        // Subdirectory — emit once
        const dirName = rel.slice(0, slash);
        if (!seen.has(dirName)) {
          seen.add(dirName);
          result.push({ path: prefix + dirName, type: 'dir', name: dirName });
        }
      }
    }
    return result;
  }

  /**
   * Get the full directory tree as a nested object.
   * Each node: { name, path, type: 'dir'|'file', children? }
   */
  getTree(dir = '') {
    const prefix = dir ? normPath(dir) + '/' : '';
    const rows = this._stmt('treeRows',
      `SELECT path FROM documents
       WHERE path LIKE ? ESCAPE '\\'
       ORDER BY path ASC`
    ).all(prefix.replace(/[%_\\]/g, '\\$&') + '%');

    const root = { name: dir || '(root)', path: dir, type: 'dir', children: [] };
    const dirMap = new Map();
    dirMap.set(dir, root);

    const ensureDir = (dirPath) => {
      if (dirMap.has(dirPath)) return dirMap.get(dirPath);
      const parts   = dirPath.split('/');
      const name    = parts[parts.length - 1];
      const parent  = parts.slice(0, -1).join('/');
      const parentNode = ensureDir(parent);
      const node = { name, path: dirPath, type: 'dir', children: [] };
      parentNode.children.push(node);
      dirMap.set(dirPath, node);
      return node;
    };

    for (const { path: docPath } of rows) {
      const rel   = docPath.slice(prefix.length);
      const parts = rel.split('/');
      const file  = parts[parts.length - 1];
      const dirParts = parts.slice(0, -1);
      const dirPath  = prefix + dirParts.join('/');
      const parentNode = dirParts.length === 0 ? root : ensureDir(dirPath.replace(/\/$/, ''));
      parentNode.children.push({ name: file, path: docPath, type: 'file' });
    }

    return root;
  }

  // ── Full-text search ─────────────────────────────────────────────────────

  /**
   * Prefix search over path and content.
   * Without `detail`, returns an array (same as before, with extra fields).
   * With `detail: true`, returns { results, total, offset, limit }.
   * User text is sanitized into quoted prefix tokens so operators cannot throw.
   * Title and path matches are ranked above content-only matches.
   */
  search(query, { limit = 20, dir = '', offset = 0, detail = false } = {}) {
    const page = this._searchPage(query, { limit, dir, offset });
    return detail ? page : page.results;
  }

  _searchPage(query, { limit = 20, dir = '', offset = 0 } = {}) {
    const lim = clampSearchLimit(limit, 20);
    const off = clampSearchOffset(offset);
    const { tokens, fts } = ftsPrefixQuery(query);
    const empty = { results: [], total: 0, offset: off, limit: lim };
    if (!tokens.length) return empty;

    const prefix = dir ? normPath(dir) + '/' : '';
    try {
      let sql = `
        SELECT d.path AS path, d.rowid AS rowid, documents_fts.rank AS rank
        FROM documents_fts
        JOIN documents d ON d.rowid = documents_fts.rowid
        WHERE documents_fts MATCH ?
      `;
      const params = [fts];
      if (prefix) {
        sql += ` AND d.path LIKE ? ESCAPE '\\'`;
        params.push(prefix.replace(/[%_\\]/g, '\\$&') + '%');
      }
      const rows = this.db.prepare(sql).all(...params);
      rows.forEach(row => { row.tier = matchTier(row.path, tokens); });
      rows.sort((a, b) => a.tier - b.tier || (a.rank - b.rank) || a.path.localeCompare(b.path));
      const total = rows.length;
      const slice = rows.slice(off, off + lim);
      const results = this._decorateSearchHits(slice, tokens);
      return { results, total, offset: off, limit: lim };
    } catch (err) {
      return empty;
    }
  }

  _decorateSearchHits(rows, tokens) {
    if (!rows.length) return [];
    const tiers = ['title', 'path', 'content'];
    const stmt = this.db.prepare(
      `SELECT rowid AS rowid, content FROM documents WHERE rowid IN (${rows.map(() => '?').join(',')})`
    );
    const byId = new Map(stmt.all(...rows.map(row => row.rowid)).map(body => [body.rowid, body.content]));
    return rows.map(row => {
      const file = row.path.split('/').pop();
      const title = file.replace(/\.md$/i, '');
      const slash = row.path.lastIndexOf('/');
      return {
        path: row.path,
        title,
        folder: slash === -1 ? '' : row.path.slice(0, slash),
        snippet: snippetAround(byId.get(row.rowid) || '', tokens),
        match: tiers[row.tier] || 'content',
        rank: row.rank,
      };
    });
  }

  // ── Version history ──────────────────────────────────────────────────────

  /**
   * Get version list for a document.
   * Returns array of { id, version, saved_at, saved_by, change_note, size_bytes }
   */
  getHistory(docPath, { limit = 50 } = {}) {
    const p = normPath(docPath);
    return this._stmt('getHistory',
      `SELECT id, version, saved_at, saved_by, change_note,
              length(content) AS size_bytes
       FROM document_versions
       WHERE path = ?
       ORDER BY version DESC
       LIMIT ?`
    ).all(p, limit);
  }

  /**
   * Get a specific version's content.
   */
  getVersion(docPath, version) {
    const p = normPath(docPath);
    return this._stmt('getVersion',
      'SELECT * FROM document_versions WHERE path = ? AND version = ?'
    ).get(p, version);
  }

  /**
   * Restore a document to a previous version.
   */
  restoreVersion(docPath, version, { updatedBy = 'unknown' } = {}) {
    const p   = normPath(docPath);
    const ver = this.getVersion(p, version);
    if (!ver) throw new Error(`Version ${version} not found for ${p}`);
    return this.putDoc(p, ver.content, {
      updatedBy,
      changeNote: `Restored from version ${version}`
    });
  }


  /**
   * Build a node/edge graph of all documents and their wiki/markdown links.
   * Cached until the next write, or for at most 5 minutes.
   * Returns { nodes, edges, scannedAt, totalFiles, isolatedCount } — no document content.
   */
  buildGraph() {
    if (this._graphCache && (Date.now() - this._graphCacheAt < 5 * 60 * 1000)) {
      return this._graphCache;
    }

    const rows = this._stmt('graphAll', 'SELECT path, content FROM documents').all();

    const byLower = new Map();
    const byBase  = new Map();
    const nodeMap = {};

    for (const row of rows) {
      const docPath = row.path;
      const base = path.basename(docPath, '.md').toLowerCase();
      byLower.set(docPath.toLowerCase(), docPath);
      if (docPath.toLowerCase().endsWith('.md')) {
        byLower.set(docPath.slice(0, -3).toLowerCase(), docPath);
      }
      if (!byBase.has(base)) byBase.set(base, docPath);

      const topDir = docPath.includes('/') ? docPath.split('/')[0] : 'root';
      nodeMap[docPath] = {
        id:    docPath,
        name:  path.basename(docPath, '.md'),
        dir:   topDir,
        links: new Set(),
      };
    }

    function resolveLink(raw, fromPath) {
      if (!raw) return null;
      let href = String(raw).trim().replace(/\\/g, '/').split('#')[0].trim();
      if (!href) return null;
      const lowerHref = href.toLowerCase();
      if (lowerHref.startsWith('http://') || lowerHref.startsWith('https://') ||
          lowerHref.startsWith('mailto:') || lowerHref.startsWith('data:')) {
        return null;
      }
      try { href = decodeURIComponent(href); } catch { /* keep raw */ }
      href = href.replace(/^\.\//, '');

      const candidates = [href];
      if (!href.toLowerCase().endsWith('.md')) candidates.push(href + '.md');

      const fromDir = path.dirname(fromPath);
      if (fromDir && fromDir !== '.') {
        const rel = path.normalize(fromDir + '/' + href).replace(/\\/g, '/');
        candidates.push(rel);
        if (!rel.toLowerCase().endsWith('.md')) candidates.push(rel + '.md');
      }

      for (const c of candidates) {
        const hit = byLower.get(c.toLowerCase());
        if (hit && hit !== fromPath) return hit;
      }

      const base = path.basename(href, '.md').toLowerCase();
      const hit  = byBase.get(base);
      if (hit && hit !== fromPath) return hit;
      return null;
    }

    const wikiRe   = /\[\[([^\]|]+)(?:\|[^\]]+)?\]\]/g;
    const mdLinkRe = /\[(?:[^\]]*)]\(([^)]+)\)/g;
    const btRe     = /`([^`\n]*\.md)`/g;

    for (const row of rows) {
      const node = nodeMap[row.path];
      const content = row.content || '';
      let m;

      wikiRe.lastIndex = 0;
      while ((m = wikiRe.exec(content)) !== null) {
        const target = resolveLink(m[1], row.path);
        if (target) node.links.add(target);
      }

      mdLinkRe.lastIndex = 0;
      while ((m = mdLinkRe.exec(content)) !== null) {
        const target = resolveLink(m[1], row.path);
        if (target) node.links.add(target);
      }

      btRe.lastIndex = 0;
      while ((m = btRe.exec(content)) !== null) {
        const target = resolveLink(m[1], row.path);
        if (target) node.links.add(target);
      }
    }

    const nodes   = [];
    const edges   = [];
    const edgeSet = new Set();

    for (const [id, node] of Object.entries(nodeMap)) {
      nodes.push({
        id,
        name:   node.name,
        dir:    node.dir,
        degree: node.links.size,
      });
      for (const target of node.links) {
        const key = id < target ? `${id}\u2192${target}` : `${target}\u2192${id}`;
        if (!edgeSet.has(key)) {
          edgeSet.add(key);
          edges.push({ source: id, target });
        }
      }
    }

    const linked = new Set();
    for (const e of edges) {
      linked.add(e.source);
      linked.add(e.target);
    }

    const result = {
      nodes,
      edges,
      scannedAt:     new Date().toISOString(),
      totalFiles:    rows.length,
      isolatedCount: nodes.length - linked.size,
    };

    this._graphCache   = result;
    this._graphCacheAt = Date.now();
    return result;
  }

  // ── Stats ────────────────────────────────────────────────────────────────

  stats() {
    const docCount     = this._stmt('countDocs',  'SELECT COUNT(*) AS c FROM documents').get().c;
    const verCount     = this._stmt('countVers',  'SELECT COUNT(*) AS c FROM document_versions').get().c;
    const totalBytes   = this._stmt('totalBytes', 'SELECT COALESCE(SUM(size_bytes),0) AS b FROM documents').get().b;
    const latestUpdate = this._stmt('latestUpd',  'SELECT MAX(updated_at) AS t FROM documents').get().t;
    const dbStat       = fs.statSync(this.dbPath);

    return {
      documents:     docCount,
      versions:      verCount,
      total_bytes:   totalBytes,
      db_file_bytes: dbStat.size,
      last_updated:  latestUpdate
    };
  }

  /**
   * Activity rows at or after sinceMs (epoch ms). Used by the dashboard heatmap
   * in place of git log.
   */
  listActivitySince(sinceMs) {
    return this._stmt('activitySince',
      `SELECT agent, op, path, ts FROM brain_activity WHERE ts >= ? ORDER BY ts ASC`
    ).all(sinceMs);
  }

  /** Documents whose updated_at is at or after sinceMs. */
  listDocsUpdatedSince(sinceMs) {
    return this._stmt('docsUpdatedSince',
      `SELECT path, updated_at, updated_by FROM documents WHERE updated_at >= ? ORDER BY updated_at ASC`
    ).all(sinceMs);
  }

  // ── Brain Activity ─────────────────────────────────────────────────────────

  /**
   * Log a brain read/write/search/list operation.
   * @param {string} agent  - normalized agent name
   * @param {'read'|'write'|'search'|'list'} op
   * @param {string|null} path
   */
  logActivity(agent, op, path = null, ok = true) {
    try {
      const actor = this._actor(agent);
      this._stmt('logActivity',
        'INSERT INTO brain_activity(agent, op, path, ok, ts, agent_raw) VALUES (?, ?, ?, ?, ?, ?)'
      ).run(actor.name, op, path || null, ok ? 1 : 0, Date.now(), actor.raw);
    } catch { /* never block callers on activity log */ }
  }

  /**
   * Return per-agent last-activity summary.
   * Returns array of { agent, last_read_ts, last_write_ts, last_ts, last_op, last_path, has_error }
   */
  getAgentActivitySummary() {
    const rows = this._stmt('agentActivitySummary', `
      SELECT agent,
             MAX(CASE WHEN op='read'  OR op='search' OR op='list' THEN ts END) AS last_read_ts,
             MAX(CASE WHEN op='write' THEN ts END) AS last_write_ts,
             MAX(ts)   AS last_ts,
             MAX(CASE WHEN ok=0 AND ts > (strftime('%s','now')-900)*1000 THEN 1 ELSE 0 END) AS recent_error,
             (SELECT op   FROM brain_activity b2 WHERE b2.agent=b1.agent ORDER BY ts DESC LIMIT 1) AS last_op,
             (SELECT path FROM brain_activity b2 WHERE b2.agent=b1.agent ORDER BY ts DESC LIMIT 1) AS last_path
      FROM   brain_activity b1
      GROUP  BY agent
    `).all();
    // Merge title-suffix or mixed-case rows that the migration has not yet folded.
    const by = new Map();
    for (const r of rows) {
      const key = canonicalAgent(r.agent);
      const cur = by.get(key);
      if (!cur) { by.set(key, { ...r, agent: key }); continue; }
      cur.last_read_ts = Math.max(cur.last_read_ts || 0, r.last_read_ts || 0) || null;
      cur.last_write_ts = Math.max(cur.last_write_ts || 0, r.last_write_ts || 0) || null;
      if ((r.last_ts || 0) >= (cur.last_ts || 0)) {
        cur.last_ts = r.last_ts;
        cur.last_op = r.last_op;
        cur.last_path = r.last_path;
      }
      cur.recent_error = cur.recent_error || r.recent_error;
    }
    return [...by.values()];
  }

  // ── Auth — Users ─────────────────────────────────────────────────────────

  /**
   * Create a user. password must be pre-hashed with bcrypt.
   */
  createUser({ id, username, passwordHash, role = 'editor' }) {
    const now = Date.now();
    this._stmt('createUser',
      `INSERT INTO users(id, username, password_hash, role, created_at)
       VALUES (?, ?, ?, ?, ?)`
    ).run(id, username, passwordHash, role, now);
    return { id, username, role };
  }

  getUserByUsername(username) {
    return this._stmt('getUserByName',
      'SELECT * FROM users WHERE username = ?'
    ).get(username);
  }

  getUserById(id) {
    return this._stmt('getUserById',
      'SELECT * FROM users WHERE id = ?'
    ).get(id);
  }

  countUsers() {
    return this._stmt('countUsers', 'SELECT COUNT(*) AS c FROM users').get().c;
  }

  setUserPassword(userId, passwordHash) {
    this._stmt('setUserPassword',
      'UPDATE users SET password_hash = ? WHERE id = ?'
    ).run(passwordHash, userId);
  }

  deleteSessionsForUser(userId) {
    return this._stmt('deleteSessionsForUser',
      'DELETE FROM user_sessions WHERE user_id = ?'
    ).run(userId).changes;
  }

  deleteUser(userId) {
    this.deleteSessionsForUser(userId);
    return this._stmt('deleteUser', 'DELETE FROM users WHERE id = ?').run(userId).changes;
  }

  updateLastLogin(userId) {
    this._stmt('updateLastLogin',
      'UPDATE users SET last_login = ? WHERE id = ?'
    ).run(Date.now(), userId);
  }

  // ── Auth — Sessions ──────────────────────────────────────────────────────

  createSession({ token, userId, ip = null, ttlMs = 30 * 24 * 60 * 60 * 1000 }) {
    const now = Date.now();
    this._stmt('createSession',
      `INSERT INTO user_sessions(token, user_id, created_at, expires_at, ip)
       VALUES (?, ?, ?, ?, ?)`
    ).run(token, userId, now, now + ttlMs, ip);
  }

  getSession(token) {
    const row = this._stmt('getSession',
      `SELECT s.*, u.username, u.role
       FROM user_sessions s
       JOIN users u ON u.id = s.user_id
       WHERE s.token = ? AND s.expires_at > ?`
    ).get(token, Date.now());
    return row || null;
  }

  deleteSession(token) {
    this._stmt('deleteSession',
      'DELETE FROM user_sessions WHERE token = ?'
    ).run(token);
  }

  purgeExpiredSessions() {
    const res = this._stmt('purgeExpired',
      'DELETE FROM user_sessions WHERE expires_at <= ?'
    ).run(Date.now());
    return res.changes;
  }

  // ── Batch import ─────────────────────────────────────────────────────────

  /**
   * Bulk-import an array of { path, content, updatedBy?, createdAt? }.
   * Uses a single transaction for speed.
   * Returns { imported, skipped } counts.
   */
  bulkImport(docs) {
    let imported = 0, skipped = 0;
    const insert = this.db.prepare(
      `INSERT OR IGNORE INTO documents(path, content, metadata, created_at, updated_at, updated_by, size_bytes)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    );
    const importTx = this.db.transaction((items) => {
      for (const doc of items) {
        try {
          const p     = normPath(doc.path);
          const meta  = parseFrontmatter(doc.content);
          const now   = doc.createdAt || Date.now();
          const bytes = Buffer.byteLength(doc.content, 'utf8');
          const actor = this._actor(doc.updatedBy || 'import');
          const res   = insert.run(p, doc.content, JSON.stringify(meta), now, now, actor.name, bytes);
          if (res.changes > 0) imported++; else skipped++;
        } catch (e) {
          skipped++;
        }
      }
    });
    importTx(docs);
    this._invalidateGraphCache();
    return { imported, skipped };
  }

  // ── App settings ─────────────────────────────────────────────────────────

  getSetting(key) {
    const row = this._stmt('getSetting',
      'SELECT value FROM app_settings WHERE key = ?'
    ).get(String(key));
    return row ? row.value : null;
  }

  setSetting(key, value) {
    this._stmt('setSetting',
      `INSERT INTO app_settings(key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
    ).run(String(key), String(value), Date.now());
  }

  // ── Lifecycle ────────────────────────────────────────────────────────────

  close() {
    this.db.close();
  }
}

module.exports = BrainStore;
