'use strict';

/**
 * Short server-side cache for swarm monitor snapshots.
 * Shared by summary, cadence, taskboard, routine-health and flag-ledger.
 *
 * Soft TTL starts a background rebuild. Callers keep getting the previous
 * snapshot until the rebuild finishes, as long as that snapshot is younger
 * than maxStaleMs (60 s). A rebuild that would push data past 60 s waits.
 * The stamp covers only Brain paths the monitor reads, so unrelated writes
 * do not force a rebuild.
 *
 * The cache holds Brain-derived monitor data only. It never stores sessions,
 * cookies, or per-user fields such as canClassify.
 */

const MONITOR_STAMP_SQL = `
  SELECT COUNT(*) AS c, MAX(updated_at) AS t FROM documents
  WHERE path = '03 - Agents/Coordination/Task Board.md'
     OR path = '03 - Agents/Agent Registry.md'
     OR path = '03 - Agents/Coordination/Routine Pauses.md'
     OR path = '03 - Agents/Coordination/Routine Aliases.md'
     OR path = '03 - Agents/Coordination/Routine Quiet Stops.md'
     OR path = '03 - Agents/Coordination/Flag Ledger.md'
     OR path LIKE '03 - Agents/Coordination/Tasks/%'
     OR path LIKE '08 - QA-and-Monitoring/Heartbeats/%'
`;

function createSwarmMonitorCache({
  ttlMs = 45 * 1000,
  maxStaleMs = 60 * 1000,
  getStamp = () => '0',
} = {}) {
  let state = { at: 0, stamp: null, data: null, pending: null };
  let computes = 0;

  function startRebuild(compute, stamp) {
    if (state.pending) return state.pending;
    const startedStamp = String(stamp || '0');
    state.pending = Promise.resolve()
      .then(() => compute())
      .then((data) => {
        computes += 1;
        state = { at: Date.now(), stamp: startedStamp, data, pending: null };
        const latest = String(getStamp() || '0');
        if (latest !== startedStamp) {
          startRebuild(compute, latest).catch(() => {});
        }
        return data;
      })
      .catch((err) => {
        state.pending = null;
        throw err;
      });
    return state.pending;
  }

  async function get(compute) {
    const now = Date.now();
    const stamp = String(getStamp() || '0');
    const age = state.data ? now - state.at : Infinity;
    const fresh = !!(state.data && state.stamp === stamp && age < ttlMs);
    if (fresh) return state.data;

    if (state.data && age < maxStaleMs) {
      startRebuild(compute, stamp).catch(() => {});
      return state.data;
    }

    if (state.pending) return state.pending;
    return startRebuild(compute, stamp);
  }

  function invalidate() {
    state = { at: 0, stamp: null, data: null, pending: null };
  }

  function peek() {
    return state.data;
  }

  function stats() {
    return {
      computes,
      cached: !!state.data,
      ageMs: state.data ? Date.now() - state.at : null,
      stamp: state.stamp,
      rebuilding: !!state.pending,
    };
  }

  return { get, invalidate, peek, stats, ttlMs, maxStaleMs };
}

function brainStamp(brainStore) {
  return monitorStamp(brainStore);
}

function monitorStamp(brainStore) {
  try {
    if (!brainStore || !brainStore.db || brainStore.db.open === false) return 'none';
    const row = brainStore.db.prepare(MONITOR_STAMP_SQL).get();
    return String(row.c) + ':' + String(row.t || 0);
  } catch {
    return 'err:' + Date.now();
  }
}

function isMonitorPath(docPath) {
  const p = String(docPath || '').replace(/\\/g, '/');
  return p === '03 - Agents/Coordination/Task Board.md'
    || p === '03 - Agents/Agent Registry.md'
    || p === '03 - Agents/Coordination/Routine Pauses.md'
    || p === '03 - Agents/Coordination/Routine Aliases.md'
    || p === '03 - Agents/Coordination/Routine Quiet Stops.md'
    || p === '03 - Agents/Coordination/Flag Ledger.md'
    || p.startsWith('03 - Agents/Coordination/Tasks/')
    || p.startsWith('08 - QA-and-Monitoring/Heartbeats/');
}

module.exports = { createSwarmMonitorCache, brainStamp, monitorStamp, isMonitorPath };
