'use strict';

/**
 * Server-side redaction for payload previews. Anything that looks like a key,
 * token, password, bearer credential, cookie or .env value is replaced before
 * the text leaves the server. This is a safety net, not a guarantee: paths that
 * look sensitive get no preview at all.
 */

const MASK = '[redacted]';

const SENSITIVE_PATH = /(^|\/)(\.env[^/]*|[^/]*\.(pem|key|p12|pfx|kdbx|keystore)|id_(rsa|dsa|ecdsa|ed25519)[^/]*|[^/]*(credential|secret|password|passwd|private[-_ ]?key|api[-_ ]?key|token|cookie)s?[^/]*)$/i;

const NAME = '(?:[a-z0-9]+[_.-])*(?:api[ _.-]?key|apikey|secret|token|passwd|password|pwd|passphrase|cookie|set-cookie|authorization|auth|bearer|private[ _.-]?key|client[ _.-]?secret|access[ _.-]?key|session[ _.-]?id|credential|signature|otp)(?:[_.-][a-z0-9]+)*';

const PATTERNS = [
  // PEM blocks
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g, '[redacted private key]'],
  // Whole header lines
  [/^(\s*(?:set-)?cookie\s*:).*$/gim, '$1 ' + MASK],
  [/^(\s*(?:proxy-)?authorization\s*:).*$/gim, '$1 ' + MASK],
  // Bearer / Basic credentials anywhere
  [/\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 ' + MASK],
  // Credentials inside URLs
  [/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/:@]+:[^\s/@]+@/gi, '$1' + MASK + '@'],
  // Known token shapes
  [/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, MASK],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, MASK],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g, MASK],
  [/\bhttps:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9/]+/g, MASK],
  [/\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{10,}\b/g, MASK],
  [/\bwhsec_[A-Za-z0-9]{10,}\b/g, MASK],
  [/\bsk-[A-Za-z0-9_-]{16,}\b/g, MASK],
  [/\bAKIA[0-9A-Z]{16}\b/g, MASK],
  [/\bAIza[0-9A-Za-z_-]{30,}\b/g, MASK],
  [/\bya29\.[0-9A-Za-z_-]{20,}\b/g, MASK],
  [/\bnpm_[A-Za-z0-9]{30,}\b/g, MASK],
  [/\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]*\b/g, MASK],
  // name = value, name: value, "name": "value"
  [new RegExp('(["\']?\\b' + NAME + '\\b["\']?\\s*[:=]\\s*)(["\']?)([^\\s"\'`,;]{3,}|[^\\n"\'`]{3,})\\2', 'gi'), (m, pre, q) => pre + q + MASK + q],
  // Markdown table rows or bullet lists: | token | abc |
  [new RegExp('(\\|\\s*' + NAME + '\\s*\\|\\s*)[^|\\n]+', 'gi'), '$1' + MASK + ' '],
  // Long opaque strings (hex or base64 style, 32+ chars with a digit)
  [/\b(?=[A-Za-z0-9+/_-]*\d)(?=[A-Za-z0-9+/_-]*[A-Za-z])[A-Za-z0-9+/_-]{32,}={0,2}/g, MASK],
  [/\b[a-f0-9]{40,}\b/gi, MASK],
];

/** UPPER_SNAKE=value lines in env-style text: mask every value when the name looks secret-ish. */
const ENV_LINE = /^(\s*(?:export\s+)?[A-Z][A-Z0-9_]*(?:KEY|SECRET|TOKEN|PASS|PASSWORD|PWD|CREDENTIAL|COOKIE|AUTH|DSN|URL)[A-Z0-9_]*\s*=\s*).+$/gm;

function redactText(input) {
  let text = String(input == null ? '' : input);
  let count = 0;
  for (const [re, rep] of PATTERNS) {
    text = text.replace(re, (...args) => {
      count += 1;
      if (typeof rep === 'function') return rep(...args);
      // Support $1 style references manually.
      return rep.replace(/\$(\d)/g, (_, n) => (args[Number(n)] == null ? '' : args[Number(n)]));
    });
  }
  text = text.replace(ENV_LINE, (m, pre) => {
    if (/\[redacted/.test(m)) return m;
    count += 1;
    return pre + MASK;
  });
  return { text, count };
}

function isSensitivePath(p) {
  return SENSITIVE_PATH.test(String(p || ''));
}

/** Clip to a size that is useful in a modal but not a document dump. */
function clipPreview(text, { maxChars = 3500, maxLines = 60, maxLineChars = 240 } = {}) {
  const lines = String(text || '').replace(/\r\n/g, '\n').split('\n');
  let truncated = false;
  const out = [];
  let used = 0;
  for (const raw of lines) {
    if (out.length >= maxLines || used >= maxChars) { truncated = true; break; }
    let line = raw;
    if (line.length > maxLineChars) { line = line.slice(0, maxLineChars - 1) + '\u2026'; truncated = true; }
    used += line.length + 1;
    out.push(line);
  }
  return { text: out.join('\n').replace(/\s+$/, ''), truncated };
}

/**
 * Build a safe preview: redact first, then clip, so a secret cannot survive by
 * straddling the clip boundary.
 */
function safePreview(raw, opts) {
  const { text, count } = redactText(raw);
  const clipped = clipPreview(text, opts);
  return { text: clipped.text, truncated: clipped.truncated, redactions: count };
}

module.exports = { redactText, clipPreview, safePreview, isSensitivePath, MASK };
