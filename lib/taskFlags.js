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

/**
 * Mutates a task object with actionable stuck metadata:
 *   isStuck / stuckClass ('overdue'|'idle'|'waiting'|'epic') / nextActor /
 *   isOverdue / isStale / isWaiting / waitingUntil / staleDays / overdueDays / stuckReason.
 * Call on any in-progress task before returning it to the client.
 */
function flagStuckTask(task, now = Date.now(), stuckDays = 5) {
  // Standing / operational tasks are not "in progress" and are never stuck.
  if (!task || task.type === 'standing' || task.status === 'standing') return;
  const today = etDay(now);
  const waitingInfo = detectWaiting(task);
  const followUpDay = getWaitingFollowUpDay(task, waitingInfo.waiting);

  // 0. Waiting row with a today-or-future follow-up date:
  //    Shown apart and does NOT count as stuck.
  if (waitingInfo.waiting && followUpDay && dayDiff(today, followUpDay) >= 0) {
    task.isStuck      = false;
    task.isWaiting    = true;
    task.waitingUntil = followUpDay;
    task.stuckClass   = 'waiting';
    task.nextActor    = resolveNextActor(task, waitingInfo);
    task.stuckReason  = waitingInfo.target
      ? `Waiting on ${waitingInfo.target} until ${followUpDay}`
      : `Waiting until ${followUpDay}`;
    return;
  }

  // 1. Past deadline? Only once the deadline day has ended in ET.
  //    A real overdue always counts as stuck.
  if (task.deadline && task.deadline !== '\u2014') {
    const dl = parseTaskDay(task.deadline);
    if (dl) {
      const d = dayDiff(dl, today);
      if (d >= 1) {
        task.isStuck     = true;
        task.isOverdue   = true;
        task.overdueDays = d;
        task.stuckClass  = 'overdue';
        task.nextActor   = resolveNextActor(task, waitingInfo);
        task.stuckReason = `Overdue by ${d}d (deadline was ${task.deadline})`;
        return;
      }
    }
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
        task.nextActor = resolveNextActor(task, waitingInfo);
        if (waitingInfo.waiting) {
          task.isWaiting   = true;
          task.stuckClass  = 'waiting';
          task.stuckReason = waitingInfo.target
            ? `Waiting ${days}d on ${waitingInfo.target} (no future follow-up date)`
            : `Waiting ${days}d (no future follow-up date)`;
        } else if (isEpicTask(task)) {
          task.stuckClass  = 'epic';
          task.stuckReason = `Epic idle for ${days}d (in progress since ${task.created})`;
        } else {
          task.stuckClass  = 'idle';
          task.stuckReason = `No activity for ${days}d (in progress since ${task.created})`;
        }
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

  // Step 2: Index epics & parent/child links across inProgress and parked
  const inProgressById = new Map();
  for (const t of inProgress) {
    if (t && t.taskId) inProgressById.set(String(t.taskId).toUpperCase(), t);
  }
  const parkedById = new Map();
  for (const t of parked) {
    if (t && t.taskId) parkedById.set(String(t.taskId).toUpperCase(), t);
  }

  // Group inProgress children by parentTaskId
  const childrenByParent = new Map();
  for (const t of inProgress) {
    const pid = t && t.parentTaskId ? String(t.parentTaskId).toUpperCase() : null;
    if (!pid) continue;
    if (!childrenByParent.has(pid)) childrenByParent.set(pid, []);
    childrenByParent.get(pid).push(t);
  }

  for (const [parentId, children] of childrenByParent.entries()) {
    const inProgParent = inProgressById.get(parentId);
    const parkedParent = parkedById.get(parentId);

    if (inProgParent) {
      // Parent epic is in In Progress: roll up stuck children under the parent so the group counts once
      const stuckChildren = children.filter(c => c.isStuck);
      const anyChildOverdue = stuckChildren.some(c => c.isOverdue);
      if (inProgParent.isStuck || stuckChildren.length > 0) {
        const childIds = children.map(c => c.taskId).filter(Boolean);
        inProgParent.isStuck = true;
        inProgParent.stuckClass = anyChildOverdue && inProgParent.isOverdue ? 'overdue' : 'epic';
        inProgParent.epicChildIds = childIds;
        inProgParent.epicChildrenCount = childIds.length;
        inProgParent.nextActor = resolveNextActor(inProgParent);
        const daysTxt = inProgParent.staleDays ? `${inProgParent.staleDays}d` : 'active';
        inProgParent.stuckReason = `Epic (${daysTxt}, +${childIds.length} child ${childIds.length === 1 ? 'task' : 'tasks'} counted once)`;

        for (const child of children) {
          // Only roll up children that are not independently waiting with future follow-up
          if (child.isStuck) {
            child.isStuck = false;
            child.stuckClass = 'epic';
            child.groupedUnderEpic = parentId;
            child.nextActor = resolveNextActor(child);
            child.stuckReason = `Grouped under epic ${parentId} (counts once)`;
          }
        }
      }
    } else if (parkedParent || isEpicTask({ title: parentId })) {
      // Parent epic is in Parked: collapse all stuck children of that parked epic to count ONCE
      const stuckChildren = children.filter(c => c.isStuck);
      if (stuckChildren.length > 0) {
        const lead = stuckChildren.find(c => c.isOverdue) || stuckChildren[0];
        const siblingIds = stuckChildren.map(c => c.taskId).filter(Boolean);
        lead.isStuck = true;
        lead.stuckClass = 'epic';
        lead.epicParentId = parentId;
        lead.epicChildIds = siblingIds;
        lead.epicChildrenCount = siblingIds.length;
        lead.nextActor = resolveNextActor(lead);
        lead.stuckReason = `Parked epic ${parentId} (${siblingIds.length} child ${siblingIds.length === 1 ? 'task' : 'tasks'} counted once)`;

        for (const child of stuckChildren) {
          if (child === lead) continue;
          child.isStuck = false;
          child.stuckClass = 'epic';
          child.groupedUnderEpic = parentId;
          child.nextActor = resolveNextActor(child);
          child.stuckReason = `Grouped under parked epic ${parentId} (counts once)`;
        }
      }
    }
  }

  // Step 3: Exact headline stats matching listed rows 1-to-1
  const stuckRows = inProgress.filter(t => t && t.isStuck === true);
  const waitingRows = inProgress.filter(t => t && t.isWaiting === true && !t.isStuck);
  const groupedRows = inProgress.filter(t => t && Boolean(t.groupedUnderEpic) && !t.isStuck);

  const byClass = { overdue: 0, idle: 0, waiting: 0, epic: 0 };
  for (const t of stuckRows) {
    const cls = STUCK_CLASSES.includes(t.stuckClass) ? t.stuckClass : 'idle';
    t.stuckClass = cls;
    if (!t.nextActor) t.nextActor = resolveNextActor(t);
    byClass[cls] += 1;
  }

  if (board.stats && typeof board.stats === 'object') {
    board.stats.stuck = stuckRows.length;
    board.stats.waiting = waitingRows.length;
    board.stats.epicRolledUp = groupedRows.length;
    board.stats.stuckByClass = byClass;
  }

  return board;
}

module.exports = {
  TASK_TZ,
  STUCK_CLASSES,
  etDay,
  dayDiff,
  parseTaskDay,
  extractParentTaskId,
  isEpicTask,
  detectWaiting,
  resolveNextActor,
  flagStuckTask,
  flagTaskBoardStuck,
};
