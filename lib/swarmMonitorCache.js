'use strict';

/**
 * Short server-side cache for swarm monitor snapshots.
 * Shared by summary, cadence, taskboard, routine-health and flag-ledger.
 * Data stays at most ttlMs stale. Concurrent callers share one in-flight compute.
 * The cache holds Brain-derived monitor data only. It never stores sessions,
 * cookies, or per-user fields such as canClassify.
 */

function createSwarmMonitorCache({ ttlMs = 45 * 1000, getStamp = () => '0' } = {}) {
  let state = { at: 0, stamp: null, data: null, pending: null };
  let computes = 0;

  function fresh(now, stamp) {
    return !!(state.data && state.stamp === stamp && (now - state.at) < ttlMs);
  }

  async function get(compute) {
    const now = Date.now();
    const stamp = String(getStamp() || '0');
    if (fresh(now, stamp)) return state.data;
    if (state.pending) return state.pending;
    state.pending = Promise.resolve()
      .then(() => compute())
      .then((data) => {
        computes += 1;
        state = { at: Date.now(), stamp, data, pending: null };
        return data;
      })
      .catch((err) => {
        state.pending = null;
        throw err;
      });
    return state.pending;
  }

  function invalidate() {
    state = { at: 0, stamp: null, data: null, pending: null };
  }

  function peek() {
    return state.data;
  }

  function stats() {
    return { computes, cached: !!state.data, ageMs: state.data ? Date.now() - state.at : null, stamp: state.stamp };
  }

  return { get, invalidate, peek, stats, ttlMs };
}

function brainStamp(brainStore) {
  try {
    if (!brainStore || !brainStore.db || brainStore.db.open === false) return 'none';
    const row = brainStore.db.prepare('SELECT COUNT(*) AS c, MAX(updated_at) AS t FROM documents').get();
    return String(row.c) + ':' + String(row.t || 0);
  } catch {
    return 'err:' + Date.now();
  }
}

module.exports = { createSwarmMonitorCache, brainStamp };
