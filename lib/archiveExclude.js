'use strict';
/**
 * Exclude patterns for the Brain Archive client.
 * Defaults match common build and dependency directory names at any depth.
 * Custom --exclude values are globs (no dependencies; a small matcher).
 */

const DEFAULT_EXCLUDES = Object.freeze([
  'node_modules', '.next', 'out', 'dist', 'build', '.cache', 'cache', '.venv',
]);

function isAbsolutePattern(s) {
  return s.startsWith('/') || s.startsWith('\\') || /^[A-Za-z]:[\\/]/.test(s);
}

function normalizePattern(raw) {
  const s = String(raw == null ? '' : raw).trim().replace(/\\/g, '/');
  if (!s) throw new Error('exclude pattern is empty');
  if (s.includes('\u0000')) throw new Error('exclude pattern must not contain NUL');
  if (isAbsolutePattern(s)) throw new Error(`exclude pattern must be relative, not an absolute path (${s})`);
  const segs = s.split('/');
  if (segs.some(seg => seg === '..')) throw new Error(`exclude pattern must not contain "..": ${s}`);
  const cleaned = segs.filter(seg => seg && seg !== '.').join('/');
  if (!cleaned) throw new Error('exclude pattern must not exclude the archive root');
  return cleaned;
}

function escapeRe(s) { return s.replace(/[|\\{}()[\]^$+?.]/g, '\\$&'); }

/** Convert a glob (with * ** ?) to a RegExp that matches a whole relative path. */
function globToRegExp(glob) {
  let i = 0;
  let out = '^';
  const s = glob;
  while (i < s.length) {
    if (s[i] === '*' && s[i + 1] === '*') {
      if (s[i + 2] === '/') { out += '(?:.*/)?'; i += 3; }
      else { out += '.*'; i += 2; }
    } else if (s[i] === '*') { out += '[^/]*'; i += 1; }
    else if (s[i] === '?') { out += '[^/]'; i += 1; }
    else { out += escapeRe(s[i]); i += 1; }
  }
  out += '$';
  return new RegExp(out);
}

function isPlainName(p) {
  return !p.includes('/') && !/[*?]/.test(p);
}

function compilePattern(raw) {
  const pat = normalizePattern(raw);
  if (pat === '**' || pat === '*') throw new Error('exclude pattern must not exclude the archive root');
  // A pattern that would match the staged manifest.json (top level) is refused.
  const matcher = isPlainName(pat)
    ? (rel) => String(rel).split('/').includes(pat)
    : (() => {
      const re = globToRegExp(pat.includes('/') ? pat : '**/' + pat);
      return (rel) => re.test(String(rel));
    })();
  if (matcher('manifest.json')) throw new Error('exclude pattern must not exclude the manifest');
  return { raw: String(raw).trim(), pat, test: matcher };
}

/**
 * Validate a user or default pattern. Throws on empty, absolute, "..",
 * patterns that exclude the root, or patterns that would match manifest.json.
 */
function validateExcludePattern(raw) {
  compilePattern(raw);
  return String(raw).trim();
}

/**
 * Build the list of compiled patterns. Defaults first, then custom --exclude
 * values, unless noDefaultExcludes is set.
 */
function resolveExcludes({ exclude = [], noDefaultExcludes = false } = {}) {
  const custom = Array.isArray(exclude) ? exclude : (exclude ? [exclude] : []);
  const raw = [
    ...(noDefaultExcludes ? [] : DEFAULT_EXCLUDES),
    ...custom.map(validateExcludePattern),
  ];
  const seen = new Set();
  const patterns = [];
  for (const r of raw) {
    const c = compilePattern(r);
    if (seen.has(c.pat)) continue;
    seen.add(c.pat);
    patterns.push(c);
  }
  return patterns;
}

/** First matching pattern's display name, or null. */
function matchExclude(rel, patterns) {
  if (!patterns || !patterns.length) return null;
  const r = String(rel || '').replace(/\\/g, '/');
  if (!r || r === '.') return null; // never the walk root
  for (const p of patterns) if (p.test(r)) return p.raw || p.pat;
  return null;
}

/**
 * Count regular files (and their bytes) under abs without following symlinks
 * and without reading file contents. Symlinks count as one file and 0 bytes.
 */
async function countTree(abs, fsp) {
  const fs = fsp || require('fs/promises');
  const path = require('path');
  let files = 0;
  let bytes = 0;
  async function rec(dir) {
    let ents;
    try { ents = await fs.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      const p = path.join(dir, e.name);
      let st;
      try { st = await fs.lstat(p); } catch { continue; }
      if (st.isSymbolicLink()) { files += 1; continue; }
      if (st.isDirectory()) { await rec(p); continue; }
      if (st.isFile()) { files += 1; bytes += Number(st.size) || 0; }
    }
  }
  await rec(abs);
  return { files, bytes };
}

function emptyStats(patterns) {
  return patterns.map(p => ({ pattern: p.raw || p.pat, files: 0, bytes: 0 }));
}

function toManifestExcludes(patterns, stats) {
  if (!patterns || !patterns.length) return undefined;
  return {
    patterns: patterns.map(p => p.raw || p.pat),
    stats: (stats || emptyStats(patterns)).map(s => ({
      pattern: String(s.pattern),
      files: Number(s.files) || 0,
      bytes: Number(s.bytes) || 0,
    })),
  };
}

function gitleaksAllowlistPaths(patterns) {
  const out = [];
  for (const p of patterns || []) {
    const name = p.pat || p.raw;
    if (isPlainName(name)) out.push('(^|/)' + name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(/|$)');
    else {
      // A conservative prefix/whole-path allowlist for glob patterns: we also
      // drop matching gitleaks findings after the run.
      const src = (p.re && p.re.source) || globToRegExp(name.includes('/') ? name : '**/' + name).source;
      out.push(src);
    }
  }
  return out;
}

module.exports = {
  DEFAULT_EXCLUDES,
  validateExcludePattern,
  resolveExcludes,
  matchExclude,
  countTree,
  emptyStats,
  toManifestExcludes,
  gitleaksAllowlistPaths,
  compilePattern,
};
