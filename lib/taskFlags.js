'use strict';

/**
 * Stuck / overdue flags for in-progress Task Board rows.
 *
 * Deadlines and start dates on the board are calendar days with no zone.
 * They are judged in America/New_York: a task is overdue only after its
 * deadline day has ended, so a task due today is never overdue ("0d").
 */

const TASK_TZ = 'America/New_York';
const DAY_MS = 86400000;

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

/**
 * Mutates a task object with isStuck / isOverdue / isStale / staleDays / stuckReason.
 * Call on any in-progress task before returning it to the client.
 */
function flagStuckTask(task, now = Date.now(), stuckDays = 5) {
  // Standing / operational tasks are not "in progress" and are never stuck.
  if (!task || task.type === 'standing' || task.status === 'standing') return;
  const today = etDay(now);
  // 1. Past deadline? Only once the deadline day has ended in ET.
  if (task.deadline && task.deadline !== '\u2014') {
    const dl = parseTaskDay(task.deadline);
    if (dl) {
      const d = dayDiff(dl, today);
      if (d >= 1) {
        task.isStuck     = true;
        task.isOverdue   = true;
        task.overdueDays = d;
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
        task.isStuck    = true;
        task.isStale    = true;
        task.staleDays  = days;
        task.stuckReason = `No activity for ${days}d (in progress since ${task.created})`;
      }
    }
  }
}

module.exports = { TASK_TZ, etDay, dayDiff, parseTaskDay, flagStuckTask };
