'use strict';

/**
 * Actionable stuck / overdue / waiting / epic flags for in-progress Task Board rows.
 *
 * Deadlines and start dates on the board are calendar days with no zone.
 * They are judged in America/New_York: a task is overdue only after its
 * deadline day has ended, so a task due today is never overdue ("0d").
 *
 * Reason classes (stuckClass):
 *   - 'overdue': deadline day has passed in ET (always counts as stuck).
 *   - 'waiting': waiting on another party / approval / external reply.
 *                If it has a today-or-future follow-up date, it is shown apart
 *                (isWaiting = true, isStuck = false) and does NOT count as stuck.
 *   - 'epic':    parent epic (or child rolled up under an epic). An epic and its
 *                children count once, never once per child.
 *   - 'idle':    in progress past stuckDays with no deadline/waiting/epic signal.
 */

const TASK_TZ = 'America/New_York';
const DAY_MS = 86400000;
const STUCK_CLASSES = ['overdue', 'idle', 'waiting', 'epic'];

const etDayFormat = new Intl.DateTimeFormat('en-CA', {
  timeZone: TASK_TZ, year: 'numeric', month: '2-digit', day: '2-digit',
});

/** YYYY-MM-DD for an instant, as the calendar day in America/New_York. */
function etDay(ms) {
  return etDayFormat.format(new Date(ms));
}

/** Whole days between two YYYY-MM-DD strings (b minus a). */
function dayDiff(a, b) {
  const pa = a.split('-').map(Number);
  const pb = b.split('-').map(Number);
  return Math.round((Date.UTC(pb[0], pb[1] - 1, pb[2]) - Date.UTC(pa[0], pa[1] - 1, pa[2])) / DAY_MS);
}

/**
 * Reduce a board date cell to an ET calendar day (YYYY-MM-DD), or null.
 * A leading YYYY-MM-DD is the day as written. Anything else that Date can
 * parse is converted to its ET day.
 */
function parseTaskDay(str) {
  if (!str || str === '\u2014' || str === '-') return null;
  const s = String(str).trim();
  if (!s || /^(none|n\/a|tbd|high|medium|normal|low)$/i.test(s)) return null;
  const lead = s.match(/^(\d{4}-\d{2}-\d{2})(?!\d)/);
  if (lead) {
    const d = new Date(lead[1] + 'T12:00:00Z');
    return Number.isNaN(d.getTime()) ? null : lead[1];
  }
  const d = new Date(s);
  if (!Number.isNaN(d.getTime())) return etDay(d.getTime());
  const m = s.match(/(\d{4}-\d{2}-\d{2})/);
  if (m) return m[1];
  return null;
}

/** Clean an agent/actor string of markdown/wikilink wrappers. */
function cleanActor(raw) {
  if (!raw) return '';
  let s = String(raw).trim();
  const wiki = s.match(/\[\[([^\]|]+)\|([^\]]+)\]\]/);
  if (wiki) s = wiki[2];
  else s = s.replace(/\[\[([^\]]+)\]\]/g, '$1');
  s = s.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1');
  s = s.replace(/[*_`]/g, '').trim();
  return s;
}

/** Extract parent TASK-YYYYMMDD-NNN from frontmatter or title/notes text. */
function extractParentTaskId(task) {
  if (!task) return null;
  if (task.parentTaskId) {
    const m = String(task.parentTaskId).toUpperCase().match(/TASK-\d{8}-\d{3}/);
    if (m) return m[0];
  }
  const text = [task.title, task.notes, task.description].filter(Boolean).join(' ');
  const m = text.match(/\b(?:child of|parent:?|subtask of|part of)\s+(TASK-\d{8}-\d{3})\b/i);
  return m ? m[1].toUpperCase() : null;
}

/** True when a task itself is marked as an epic. */
function isEpicTask(task) {
  if (!task) return false;
  if (task.isEpic) return true;
  const title = String(task.title || '');
  return /\(epic\)|\bepic\b:/i.test(title);
}

/**
 * Detect whether a task is waiting on an external party / review / approval,
 * and extract the target party if named.
 */
function detectWaiting(task) {
  if (!task) return { waiting: false, target: '' };
  if (task.waitingOn) {
    return { waiting: true, target: cleanActor(task.waitingOn) };
  }
  const text = [task.title, task.reason, task.description].filter(Boolean).join(' ');
  if (!text) return { waiting: false, target: '' };

  // Explicit "Waiting on X" / "Awaiting X" / "Blocked on X"
  const m = text.match(/\b(?:waiting on|awaiting|blocked on)\s+([^.;,()\n]{2,60})/i);
  if (m) {
    const rawTarget = m[1].trim();
    let target = (/\bpeter\b/i.test(rawTarget) && /\bbrad\b/i.test(rawTarget))
      ? 'peter, brad'
      : rawTarget
          .replace(/\s+(?:live check|closure confirmation|merge|sign-?off|review|approval|reply|response).*$/i, '')
          .trim();
    if (!target) target = m[1].trim();
    return { waiting: true, target };
  }

  // "re-check requested" / "re-review requested" / "pending <party> check" / "needs AWS access"
  if (/\b(?:re-?check requested|re-?review requested|awaiting\b|needs\s+[a-z0-9\s-]{2,25}\s+access)\b/i.test(text)) {
    return { waiting: true, target: '' };
  }
  return { waiting: false, target: '' };
}

/**
 * Resolve a clear, non-empty next actor for a stuck or waiting task.
 */
function resolveNextActor(task, waitingInfo) {
  if (task && task.nextActor && cleanActor(task.nextActor)) {
    return cleanActor(task.nextActor);
  }
  const owner = cleanActor(task && task.agent);
  const w = waitingInfo || detectWaiting(task);
  if (w.waiting && w.target) {
    const t = w.target.trim();
    // Map common phrases like "owner merge" -> owner/jimmy, "Peter ... and Brad ..." -> "peter, brad"
    if (/^owner$/i.test(t)) return owner || 'jimmy';
    if (/\bpeter\b/i.test(t) && /\bbrad\b/i.test(t)) return 'peter, brad';
    if (t.length <= 36) return t;
  }
  if (owner) return owner;
  return 'unassigned (gunny triage)';
}

/**
 * Find a follow-up calendar day (YYYY-MM-DD) for a waiting task:
 * explicit frontmatter followUpDate, or task.deadline when the task is waiting.
 */
function getWaitingFollowUpDay(task, isWaiting) {
  if (!task) return null;
  if (task.followUpDate) {
    const d = parseTaskDay(task.followUpDate);
    if (d) return d;
  }
  if (isWaiting && task.deadline && task.deadline !== '\u2014') {
    const d = parseTaskDay(task.deadline);
    if (d) return d;
  }
  return null;
}


// ---------------------------------------------------------------------------
// Day 22 (TASK-20261230-013): remaining gate, next actor, open-until, standing.
// ---------------------------------------------------------------------------

const MONTH_NUM = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };

function pad2(n) { return String(n).padStart(2, '0'); }

function validDay(y, m, d) {
  if (!(m >= 1 && m <= 12 && d >= 1 && d <= 31)) return null;
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null;
  return y + '-' + pad2(m) + '-' + pad2(d);
}

/**
 * Parse a date written after "open until": YYYY-MM-DD, M/D/YYYY, or
 * "January 4, 2027". A date without an explicit four-digit year is unclear
 * and never hides a row.
 */
function parseOpenUntilDay(raw, refDay) {
  const s = String(raw || '').trim();
  let y = null, m = null, d = null;
  let g = s.match(/^(\d{4})-(\d{2})-(\d{2})(?![\d-])/);
  if (g) { y = +g[1]; m = +g[2]; d = +g[3]; }
  if (!g) {
    g = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})(?![\d/])/);
    if (g) { m = +g[1]; d = +g[2]; y = +g[3]; }
  }
  if (!g) {
    g = s.match(/^([A-Za-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s+(\d{4}))(?!\d)/);
    if (g && /^(jan(uary)?|feb(ruary)?|mar(ch)?|apr(il)?|may|june?|july?|aug(ust)?|sep(t|tember)?|oct(ober)?|nov(ember)?|dec(ember)?)$/i.test(g[1])) {
      m = MONTH_NUM[g[1].slice(0, 3).toLowerCase()]; d = +g[2]; y = +g[3];
    } else g = null;
  }
  if (!g || y == null) return null;
  return validDay(y, m, d);
}

function unclearOpenUntil(raw) {
  const value = clipForOpen(raw);
  return 'Open-until date unclear' + (value ? ' ("' + value + '")' : '') + ': write a valid date with a year; this row is checked normally.';
}

function clipForOpen(raw) {
  const s = String(raw || '').replace(/[*_\x60]/g, '').replace(/\s+/g, ' ').trim();
  return s.length > 40 ? s.slice(0, 39) + '\u2026' : s;
}

const NEGATION_RE = /\b(?:not|never|no|nor|neither|none|nothing|nobody|without|cannot|no\s+longer|unable|refuse[sd]?|stop(?:ped|s)?)\b|n't\b|\bavoid(?:s|ing)?\s+(?:leaving|keeping)\b/i;
const HOLD_RE = /\b(?:leav(?:e|es|ing)|left|keep(?:s|ing)?|kept|stay(?:s|ing)?|remain(?:s|ing)?|hold(?:s|ing)?)\b|\b(?:must|should|shall)(?:\s+not|n't)\s+be\b/i;
// A line ending in one of these cannot be a finished sentence.
const UNFINISHED_END_RE = /(?:\b(?:not|never|cannot|no\s+longer|be|been|is|are|was|to|the|a|an|this|that|it|them|and|or|leave|leaving|keep|keeping|stay|remain)|n't)$/i;
// "- item" and "* item" are both markdown bullets.
const LIST_OR_BLOCK_RE = /^\s*(?:[-*+•>]\s+|#{1,6}\s+|\d+[.)]\s+|\|)/;
const NOTHING_OUTSTANDING_RE = /^(?:nothing left|no remaining items)$/i;
/** "Nothing left" / "No remaining items" mean there is no outstanding gate. */
function isNothingOutstanding(text) {
  const s = stripMd(text).replace(LIST_OR_BLOCK_RE, '').replace(/^[\s:.\-]+|[\s.;,!]+$/g, '');
  return NOTHING_OUTSTANDING_RE.test(s);
}

/** Standalone "No notes to keep" is not hold-open language. */
function isBenignHoldPhrase(text) {
  const s = stripMd(text).replace(LIST_OR_BLOCK_RE, '').replace(/^[\s:.\-]+|[\s.;,!]+$/g, '');
  return isNothingOutstanding(s) || /^no notes to keep$/i.test(s);
}

/** True when a wrapped sentence carries on from the line above. Unclear cases are not carried. */
function carriesOver(line) {
  const t = line.trim();
  if (!t || /^(?:#{1,6}(?:\s|$)|\|)/.test(t) || /[.;!?:|]$/.test(t)) return false;
  // A list item is its own statement and does not continue onto the next plain line.
  if (LIST_OR_BLOCK_RE.test(t)) return false;
  if (isBenignHoldPhrase(t)) return false;
  if (UNFINISHED_END_RE.test(t)) return true;
  const last = t.split(/[.;!?,:]/).pop();
  return NEGATION_RE.test(last) && HOLD_RE.test(last);
}

/** True when the clause negates the following "open until" phrase. */
function isNegatedOpenUntil(prefix) {
  const s = String(prefix || '').replace(/[\u2018\u2019]/g, "'");
  const lines = s.split(/\r?\n/);
  let context = lines.pop();
  if (lines.length && !LIST_OR_BLOCK_RE.test(context)
      && carriesOver(lines[lines.length - 1])) {
    context = lines[lines.length - 1] + ' ' + context;
  }
  const clause = context
    .split(/[.;!?,:]|\b(?:but|however|although|while|so)\b/i).pop();
  if (isBenignHoldPhrase(clause)) return false;
  // "No blockers and open until" is two statements. "Never leave this unfinished
  // and open until" is one, so its negation still applies.
  const parts = clause.split(/\band\b/i);
  const tail = parts.pop();
  if (NEGATION_RE.test(tail)) return true;
  if (!parts.length || !/^\s*(?:still|left|kept)?\s*$/i.test(tail)) return false;
  const head = parts.join('and');
  if (isBenignHoldPhrase(head)) return false;
  return NEGATION_RE.test(head) && HOLD_RE.test(head);
}

function stripMd(s) {
  return String(s || '').replace(/[*_\x60]/g, '').replace(/\s+/g, ' ').trim();
}

function clip(s, n) {
  const t = stripMd(s).replace(/^[\s:.\-]+|[\s.;,]+$/g, '');
  return t.length > n ? t.slice(0, n - 1).trim() + '\u2026' : t;
}

const GATE_END = String.raw`(?=\s*(?:;|\n|$|\bNext actor\b|\bNext:|\bHeader\b))`;

/**
 * Pull explicit stuck-flag hints out of board row text or a task file body.
 * Only labelled fields count: "Remaining gate:", "Next step:", "Next actor:",
 * "Next:", "open until <date>". Nothing is inferred from prose.
 */
function stuckHintsFromText(text, refDay) {
  const src = String(text || '');
  const out = { remainingGate: '', nextActor: '', openUntil: '' };
  let m = src.match(new RegExp(String.raw`\bRemaining gate:\s*(.{2,300}?)` + GATE_END, 'i'));
  if (!m) m = src.match(new RegExp(String.raw`\bNext step:\s*(.{2,300}?)` + GATE_END, 'i'));
  if (m) {
    const gate = clip(m[1], 200);
    out.remainingGate = isNothingOutstanding(gate) ? '' : gate;
  }
  m = src.match(/\bNext(?: actor)?:\s*([^\n]{1,120})/i);
  if (m) out.nextActor = stripMd(m[1]).slice(0, 120);
  const openRe = /\bopen[\s-]+until\b[^\S\n]*:?[^\S\n]*(?:the\s+)?/gi;
  let om;
  while ((om = openRe.exec(src)) !== null) {
    let rest = src.slice(openRe.lastIndex, openRe.lastIndex + 160);
    // Do not turn a date cut off by the scan limit into a different valid date.
    if (openRe.lastIndex + rest.length < src.length && /[\w/:-]$/.test(rest)
        && /[\w/:-]/.test(src[openRe.lastIndex + rest.length])) {
      rest = rest.replace(/[\w/:-]+$/, '');
    }
    // Stop at the end of the clause, keeping a comma before an explicit year.
    const cut = rest.match(/^(?:[^\n;,)]|,(?=\s*\d{4}\b))*/);
    let raw = cut ? cut[0] : '';
    raw = raw.replace(/^(?:\*\*|__|\x60)+/, '');
    const isoOrSlash = raw.match(/^(\d{4}-\d{2}-\d{2}T[^\s.;]*)/);
    raw = raw.split(/\.(?=\s|$|[*_\x60])/)[0];
    // A period after a month abbreviation ("Jan. 4, 2027") is not a sentence end.
    const abbrev = (cut ? cut[0] : '').match(/^([A-Za-z]{3,9}\.\s+\d{1,2}(?:st|nd|rd|th)?(?:,?\s+\d{4})?)/);
    if (abbrev) raw = abbrev[1];
    if (isoOrSlash) raw = isoOrSlash[1];
    raw = raw.split(/[*_\x60]/)[0].trim();
    const contextStart = Math.max(0, om.index - 300);
    let prefix = src.slice(contextStart, om.index);
    if (contextStart > 0 && !/\s/.test(src[contextStart - 1])) prefix = prefix.replace(/^\S+/, '');
    // Keep "* item" bullets so they are judged the same as "- item".
    prefix = prefix.replace(/(^|\n)([ \t]*)\*(?=[ \t])/g, '$1$2-');
    prefix = prefix.replace(/[*_\x60]/g, '');
    if (isNegatedOpenUntil(prefix)) {
      out.openUntilIssue = 'Negated "open until" ignored; this row is checked normally.';
      continue;
    }
    const parsed = parseOpenUntilDay(raw, refDay);
    if (parsed) {
      out.openUntil = parsed;
      delete out.openUntilIssue;
      break;
    }
    out.openUntilIssue = unclearOpenUntil(raw);
  }
  return out;
}

let redactHint = (s) => s;
try { const { redactText } = require('./redact'); redactHint = (s) => { const r = redactText(s); return String(r && typeof r === 'object' ? r.text : r); }; } catch {}

/**
 * The first named actor in a "Next actor" value, e.g.
 * "peter, then luther closes" -> "peter"; "lex, then luther reviews" -> "lex".
 * Returns '' when the value does not start with a name. Never guesses.
 */
function firstActor(value) {
  let s = stripMd(value).replace(/^[\s:\-]+/, '');
  if (!s) return '';
  // A new sentence ends the name: "gunny. Header gunny" -> "gunny".
  // Initials and titles ("J. Smith", "Dr. Smith") are part of the name.
  s = s.split(/(?<!\b(?:[A-Z]|Dr|Mr|Mrs|Ms|St))\.\s+/)[0];
  s = s.split(/\s*(?:;|\(|\)|,\s*then\b|\bthen\b|\band then\b|\bafter that\b|\u2192|->)\s*/i)[0].trim();
  s = s.replace(/[\s.]+$/, '');
  // "luther, recheck on/after 2027-01-04" -> "luther": a name followed by what they do.
  const lead = s.match(/^([A-Za-z][A-Za-z'-]{1,23}),\s*(?:re-?check|check|confirm|verify|review|merge|deploy|close|file|send|run|once|after|before|when|on|by|if)\b/i);
  if (lead && !/^(blocked|waiting|pending|done|none|unknown|unassigned|tbd)$/i.test(lead[1])) return lead[1];
  if (!s || s.length > 40) return '';
  if (/^(tbd|none|n\/a|unknown|unassigned|\?+|-+)$/i.test(s)) return '';
  if (!/[A-Za-z]/.test(s)) return '';
  if (s.includes(',')) {
    // Several named actors act together ("peter, brad"). Anything else after a comma is not a name.
    const parts = s.split(',').map(x => x.trim());
    if (parts.length > 3 || !parts.every(x => /^[A-Za-z][A-Za-z .'-]{0,24}$/.test(x) && x.split(' ').length <= 2)) return '';
    return parts.join(', ');
  }
  if (s.split(' ').length > 4) return '';
  return s;
}

function actorKey(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

/** Standing order: explicit type/status standing, the Standing section, or a label at the start of the title. */
function isStandingOrder(task) {
  if (!task) return false;
  if (task.type === 'standing' || task.status === 'standing') return true;
  if (String(task.fileStatus || '').toLowerCase() === 'standing') return true;
  if (task.section === 'standing' || task.section === 'standingSection') return true;
  const title = String(task.title || '').trim().replace(/^[*_\x60]+/, '');
  return /^(?:\[\s*standing(?: order)?\s*\]|\(\s*standing(?: order)?\s*\)|standing(?: order)?(?:[*_\x60]+)?\s*(?::|[\u2013\u2014|]|-(?:\s|$))|standing order(?:[*_\x60]+)?\s*$)/i.test(title);
}

const FAR_DEADLINE_DAYS = 90;

/** Deadline changes explicitly recorded in existing board text or task files. */
function movedDeadlineFromText(text) {
  const src = String(text || '').replace(/[*_\x60]/g, '');
  const re = /\b(?:deadline\s+(?:(?:was|has been|is)\s+)?(?:moved|changed|extended|postponed|pushed(?: back)?|rescheduled)|(?:moved|changed|extended|postponed|rescheduled)\s+(?:the\s+)?deadline)\s+(?:from\s+(\d{4}-\d{2}-\d{2})(?:\s+\d{1,2}:\d{2}\s*(?:AM|PM)?(?:\s*ET)?)?\s+)?to\s+(\d{4}-\d{2}-\d{2})(?!\d)/gi;
  const found = [];
  let m;
  while ((m = re.exec(src)) !== null) {
    const before = src.slice(src.lastIndexOf('\n', m.index) + 1, m.index).split(/[.;!?]/).pop();
    if (/\b(?:not|never|will|would|should|could|propose[sd]?|if)\b|n't\b/i.test(before.replace(/.*\bTASK-\d+/i, ''))) continue;
    const to = parseOpenUntilDay(m[2]);
    if (to) found.push({ from: m[1] ? parseOpenUntilDay(m[1]) : null, to });
  }
  return found;
}

const AUTOMATED_EDIT_RE = /\b(?:bulk[ -](?:edit|edited|edits|update|updated|updates|change|changes|cleanup|import|migration)|board[ -]cleanup|automated[ -](?:edit|update|cleanup|sync)|backfilled)\b/i;

/** Strict calendar day for quiet notes; loose date guesses are not reliable here. */
function reliableActivityDay(value) {
  const s = String(value == null ? '' : value).trim();
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})(.*)$/);
  if (!m) return null;
  const day = validDay(+m[1], +m[2], +m[3]);
  if (!day) return null;
  const rest = m[4];
  if (!rest) return day;
  if (/^T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?$/.test(rest)) {
    const ms = Date.parse(s);
    if (Number.isNaN(ms)) return null;
    return /(?:Z|[+-]\d{2}:?\d{2})$/.test(rest) ? etDay(ms) : day;
  }
  if (/^\s+(?:at\s+)?~?\d{1,2}:\d{2}(?:\s*(?:AM|PM))?(?:\s+E[SD]?T)?$/i.test(rest)) return day;
  return null;
}

/**
 * Dates of clearly labelled updates in a board row or task file.
 * Other dates (deadlines, meetings, descriptions) and document modified times are ignored.
 */
function updateDaysFromText(text) {
  const days = new Set();
  let fenced = false;
  let skipSection = false;
  const label = '(?:status[ -]check|status[ -]update[d]?|last[ -]update[d]?|diagnostic[ -]update|progress(?:[ -]note)?|update[d]?|notes?|claimed|deployed|done)';
  const re = new RegExp('^[\\s>#*+-]*' + label
    + '[\\s:(\\[\\-\\u2013\\u2014]*(?:on\\s+)?(\\d{4}-\\d{2}-\\d{2}(?:T\\d{2}:\\d{2}(?::\\d{2}(?:\\.\\d+)?)?(?:Z|[+-]\\d{2}:?\\d{2}))?)(?![\\w-])', 'i');
  for (const original of String(text || '').split(/\r?\n/)) {
    if (/^\s*(?:\x60{3}|~~~)/.test(original)) { fenced = !fenced; continue; }
    if (fenced) continue;
    const heading = /^\s*#{1,6}\s+/.test(original);
    if (heading) skipSection = AUTOMATED_EDIT_RE.test(original);
    if (skipSection) continue;
    const line = original.replace(/[*_\x60]/g, '').replace(/^\s*>\s?/, '').replace(/^\s*#+\s*/, '');
    // A single board cell may contain several sentences; judge each separately.
    for (const sentence of line.split(/<br\s*\/?>|(?<=[.!?;|])\s+/i)) {
      if (AUTOMATED_EDIT_RE.test(sentence)) continue;
      const m = sentence.trim().match(re);
      if (m) {
        const day = reliableActivityDay(m[1]);
        if (day) days.add(day);
      }
    }
  }
  return [...days].sort();
}

/** Quiet display-only notes. These never change stuck counts, the ledger, or alerts. */
function addQuietNotes(task, today, stuckDays, hints) {
  const notes = [];
  if (hints.openUntilIssue) notes.push(redactHint(hints.openUntilIssue));
  const deadlineDay = (task.deadline && task.deadline !== '\u2014') ? parseTaskDay(task.deadline) : null;
  if (hints.openUntil && dayDiff(today, hints.openUntil) >= 0) {
    notes.push('Open by design until ' + hints.openUntil);
  }
  if (deadlineDay && dayDiff(today, deadlineDay) >= 0) {
    let since = reliableActivityDay(task.created);
    if (since && since > today) since = null;
    const updates = [
      ...(Array.isArray(task.docUpdateDays) ? task.docUpdateDays : []),
      ...updateDaysFromText([task.title, task.reason, task.description].filter(Boolean).join('\n')),
    ];
    for (const value of updates) {
      const d = reliableActivityDay(value);
      if (d && d <= today && (!since || d > since)) since = d;
    }
    const waitingInfo = detectWaiting(task);
    const followUpDay = getWaitingFollowUpDay(task, waitingInfo.waiting);
    const waitingAhead = waitingInfo.waiting && followUpDay && dayDiff(today, followUpDay) >= 0;
    if (since && !waitingAhead) {
      const days = dayDiff(since, today);
      if (days > stuckDays) notes.push('No recent activity for ' + days + ' days');
    }
    const ahead = dayDiff(today, deadlineDay);
    if (ahead > FAR_DEADLINE_DAYS) {
      notes.push('Deadline ' + deadlineDay + ' is far off (' + ahead + ' days away; limit ' + FAR_DEADLINE_DAYS + ')');
    }
    const moves = [];
    if (Array.isArray(task.docDeadlineMoves)) moves.push(...task.docDeadlineMoves);
    moves.push(...movedDeadlineFromText([task.title, task.reason, task.description].filter(Boolean).join('\n')));
    const move = moves.filter(x => x && x.to === deadlineDay).pop();
    if (move) {
      notes.push('Deadline moved ' + (move.from ? 'from ' + move.from + ' ' : '') + 'to ' + move.to);
    } else if (task.docPreviousDeadline && parseOpenUntilDay(task.docPreviousDeadline) && task.docPreviousDeadline !== deadlineDay) {
      notes.push('Deadline moved from ' + parseOpenUntilDay(task.docPreviousDeadline) + ' to ' + deadlineDay);
    }
  }
  if (notes.length) task.quietNotes = notes;
  else delete task.quietNotes;
}

/** Merge hints: the board row wins, then the task file. */
function stuckHintsFor(task, refDay) {
  const row = stuckHintsFromText([task.title, task.reason, task.description].filter(Boolean).join('\n'), refDay);
  let openUntil = row.openUntil || '';
  let openUntilIssue = row.openUntilIssue || '';
  if (!openUntil && !openUntilIssue) {
    if (task.docOpenUntil) {
      openUntil = parseOpenUntilDay(task.docOpenUntil, refDay) || '';
      if (!openUntil) openUntilIssue = unclearOpenUntil(task.docOpenUntil);
    } else if (task.docOpenUntilIssue) {
      openUntilIssue = task.docOpenUntilIssue;
    }
  }
  return {
    remainingGate: isNothingOutstanding(row.remainingGate || task.docRemainingGate || '')
      ? ''
      : (row.remainingGate || task.docRemainingGate || ''),
    nextActor: row.nextActor || task.docNextActor || '',
    openUntil,
    openUntilIssue,
  };
}

function flagStuckTask(task, now = Date.now(), stuckDays = 5) {
  if (!task) return;
  delete task.quietNotes;
  evaluateStuckTask(task, now, stuckDays);
  const today = etDay(now);
  if (isStandingOrder(task)) {
    task.standingExcluded = true;
    delete task.quietNotes;
    return;
  }
  addQuietNotes(task, today, stuckDays, stuckHintsFor(task, today));
}

/**
 * Set remainingGate / nextActor on a stuck row from labelled fields only.
 * Unparsed values are stated plainly; the owner is never substituted.
 */
function describeStuckGate(task, refDay, waitingInfo) {
  const h = stuckHintsFor(task, refDay);
  // A row that says it is waiting on a named party names that party as next actor.
  const waitingActor = waitingInfo && waitingInfo.waiting && waitingInfo.target ? firstActor(waitingInfo.target) : '';
  const actor = firstActor(h.nextActor) || waitingActor;
  task.remainingGate = h.remainingGate ? redactHint(h.remainingGate) : null;
  task.remainingGateParsed = !!h.remainingGate;
  task.nextActor = actor ? redactHint(actor) : null;
  task.nextActorParsed = !!actor;
  const owner = cleanActor(task.agent);
  const ownerFirst = actorKey(owner).split(' ')[0] || '';
  task.nextActorDiffersFromOwner = !!(actor && ownerFirst && actorKey(actor).split(' ')[0] !== ownerFirst);
  const gateText = task.remainingGateParsed ? 'Remaining gate: ' + task.remainingGate : 'Remaining gate not stated';
  const actorText = task.nextActorParsed ? 'Next actor: ' + task.nextActor : 'Next actor not stated';
  task.stuckReason = [task.stuckBasis, gateText, actorText].filter(Boolean).join('. ');
}

/**
 * Mutates a task object with actionable stuck metadata:
 *   isStuck / stuckClass ('overdue'|'idle'|'waiting'|'epic') / nextActor /
 *   isOverdue / isStale / isWaiting / waitingUntil / staleDays / overdueDays / stuckReason.
 * Call on any in-progress task before returning it to the client.
 */
function evaluateStuckTask(task, now = Date.now(), stuckDays = 5) {
  if (!task) return;
  // Day 22: standing orders are never stuck tasks.
  if (isStandingOrder(task)) {
    task.standingExcluded = true;
    return;
  }
  const today = etDay(now);
  const waitingInfo = detectWaiting(task);
  const followUpDay = getWaitingFollowUpDay(task, waitingInfo.waiting);
  const hints = stuckHintsFor(task, today);

  // Day 22: an explicit "open until <date>" keeps the row open by design through
  // that day. It is not stuck before then; after that day it can flag again.
  if (hints.openUntil && dayDiff(today, hints.openUntil) >= 0) {
    task.isStuck = false;
    task.openUntil = hints.openUntil;
    task.notStuckReason = 'Open by design until ' + hints.openUntil;
    return;
  }
  if (hints.openUntil) task.openUntil = hints.openUntil;

  // 0. Waiting row with a today-or-future follow-up date:
  //    Shown apart and does NOT count as stuck.
  if (waitingInfo.waiting && followUpDay && dayDiff(today, followUpDay) >= 0) {
    task.isStuck      = false;
    task.isWaiting    = true;
    task.waitingUntil = followUpDay;
    task.stuckClass   = 'waiting';
    task.nextActor    = resolveNextActor(task, waitingInfo);
    task.stuckReason  = waitingInfo.target
      ? 'Waiting on ' + waitingInfo.target + ' until ' + followUpDay
      : 'Waiting until ' + followUpDay;
    return;
  }

  const deadlineDay = (task.deadline && task.deadline !== '\u2014') ? parseTaskDay(task.deadline) : null;
  // A separate follow-up date that has passed needs attention even when the
  // task's final deadline is still today or later. A passed deadline stays overdue.
  if (waitingInfo.waiting && task.followUpDate && followUpDay && dayDiff(followUpDay, today) >= 1
      && (!deadlineDay || dayDiff(today, deadlineDay) >= 0)) {
    const late = dayDiff(followUpDay, today);
    task.isStuck     = true;
    task.isWaiting   = true;
    task.waitingUntil = null;
    task.staleDays   = late;
    task.stuckClass  = 'waiting';
    task.stuckBasis  = 'Waiting ' + (waitingInfo.target ? 'on ' + waitingInfo.target + ': ' : '')
      + 'follow-up date ' + followUpDay + ' passed ' + late + 'd ago';
    describeStuckGate(task, today, waitingInfo);
    return;
  }
  // Day 22: a deadline today or later means the row is on schedule, so it is
  // neither overdue nor idle. It flags as overdue once the deadline day passes.

  // 1. Past deadline? Only once the deadline day has ended in ET.
  //    A real overdue always counts as stuck.
  if (deadlineDay) {
    const d = dayDiff(deadlineDay, today);
    if (d >= 1) {
      task.isStuck     = true;
      task.isOverdue   = true;
      task.overdueDays = d;
      task.stuckClass  = 'overdue';
      task.stuckBasis  = 'Overdue by ' + d + 'd (deadline was ' + task.deadline + ')';
      describeStuckGate(task, today, waitingInfo);
      return;
    }
    return;
  }

  // 2. Stale (started more than stuckDays calendar days ago)?
  if (task.created && task.created !== '\u2014') {
    const started = parseTaskDay(task.created);
    if (started) {
      const days = dayDiff(started, today);
      if (days > stuckDays) {
        task.isStuck   = true;
        task.isStale   = true;
        task.staleDays = days;
        if (waitingInfo.waiting) {
          task.isWaiting   = true;
          task.stuckClass  = 'waiting';
          task.stuckBasis = waitingInfo.target
            ? 'Waiting ' + days + 'd on ' + waitingInfo.target + ' (no future follow-up date)'
            : 'Waiting ' + days + 'd (no future follow-up date)';
        } else {
          task.stuckClass  = 'idle';
          task.stuckBasis = 'No activity for ' + days + 'd (in progress since ' + task.created + ')';
        }
        describeStuckGate(task, today, waitingInfo);
      }
    }
  }
}

/**
 * Board-level actionable stuck evaluation:
 *   1. Runs flagStuckTask on every in-progress row.
 *   2. Deduplicates epics and their children (whether the epic is inProgress or parked)
 *      so an epic and its children count once.
 *   3. Updates board.stats.stuck, board.stats.waiting, board.stats.epicRolledUp,
 *      and board.stats.stuckByClass so headline counts match listed rows 1-to-1.
 */
function flagTaskBoardStuck(board, now = Date.now(), stuckDays = 5) {
  if (!board || typeof board !== 'object') return board;
  const inProgress = Array.isArray(board.inProgress) ? board.inProgress : [];
  const parked = Array.isArray(board.parked) ? board.parked : [];

  // Step 1: Individual row classification
  for (const t of inProgress) {
    const parentId = extractParentTaskId(t);
    if (parentId) t.parentTaskId = parentId;
    flagStuckTask(t, now, stuckDays);
  }

  // Step 2 (Day 22): epics are roll-ups, never stuck tasks themselves. Each child
  // is judged on its own by the normal stuck rules, so a stuck child is never
  // hidden under its epic.
  const childIdsByParent = new Map();
  for (const t of inProgress) {
    const pid = t && t.parentTaskId ? String(t.parentTaskId).toUpperCase() : null;
    if (!pid || !t.taskId) continue;
    if (!childIdsByParent.has(pid)) childIdsByParent.set(pid, []);
    childIdsByParent.get(pid).push(t.taskId);
  }
  for (const t of inProgress) {
    if (!t) continue;
    const id = t.taskId ? String(t.taskId).toUpperCase() : '';
    const kids = childIdsByParent.get(id) || [];
    if (isEpicTask(t)) {
      t.isEpicRollup = true;
      if (kids.length) { t.epicChildIds = kids; t.epicChildrenCount = kids.length; }
      t.isStuck = false;
      t.stuckClass = 'epic';
      t.notStuckReason = 'Epic: roll-up only, not counted as stuck';
      const h = stuckHintsFor(t, etDay(now));
      const actor = firstActor(h.nextActor);
      t.epicNextStep = h.remainingGate || null;
      t.epicNextActor = actor || null;
    }
    if (t.isEpicRollup) delete t.quietNotes;
    if (t.parentTaskId) t.childOfEpic = String(t.parentTaskId).toUpperCase();
    delete t.groupedUnderEpic;
  }

  // Build before the project filter removes the standing buckets.
  const exclusions = [];
  const seenExclusions = new Set();
  const addExclusion = (t, reason) => {
    if (!t) return;
    const id = String(t.taskId || '');
    const key = id || t;
    if (seenExclusions.has(key)) return;
    seenExclusions.add(key);
    exclusions.push({ taskId: id, reason });
  };
  for (const t of inProgress) if (t && t.standingExcluded) addExclusion(t, 'marked as standing');
  for (const bucket of ['scheduled', 'active', 'inactive']) {
    for (const t of (board.standing && board.standing[bucket]) || []) {
      if (t && (t.boardSection || t.workflowStatus) === 'inProgress') addExclusion(t, 'moved to standing');
    }
  }
  for (const id of board.standingSectionIds || []) addExclusion({ taskId: id }, 'Standing section');
  board.standingExclusions = exclusions;

  // Step 3: Exact headline stats matching listed rows 1-to-1
  const stuckRows = inProgress.filter(t => t && t.isStuck === true);
  const waitingRows = inProgress.filter(t => t && t.isWaiting === true && !t.isStuck);
  const groupedRows = inProgress.filter(t => t && Boolean(t.groupedUnderEpic) && !t.isStuck);

  const byClass = { overdue: 0, idle: 0, waiting: 0, epic: 0 };
  for (const t of stuckRows) {
    const cls = STUCK_CLASSES.includes(t.stuckClass) ? t.stuckClass : 'idle';
    t.stuckClass = cls;
    byClass[cls] += 1;
  }

  if (board.stats && typeof board.stats === 'object') {
    board.stats.stuck = stuckRows.length;
    board.stats.waiting = waitingRows.length;
    board.stats.epicRolledUp = groupedRows.length;
    board.stats.epicsNotCounted = inProgress.filter(t => t && t.isEpicRollup).length;
    board.stats.standingExcluded = inProgress.filter(t => t && t.standingExcluded).length;
    board.stats.stuckByClass = byClass;
  }

  return board;
}

module.exports = {
  TASK_TZ,
  FAR_DEADLINE_DAYS,
  updateDaysFromText,
  movedDeadlineFromText,
  STUCK_CLASSES,
  etDay,
  dayDiff,
  parseTaskDay,
  extractParentTaskId,
  isEpicTask,
  detectWaiting,
  resolveNextActor,
  stuckHintsFromText,
  parseOpenUntilDay,
  firstActor,
  isStandingOrder,
  flagStuckTask,
  flagTaskBoardStuck,
};
