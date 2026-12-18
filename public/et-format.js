/**
 * One shared America/New_York (ET) formatter for alert dates, used by the API
 * (lib/alertTriage.js adds dateET / resolvedAtET) and by the /swarm UI.
 *
 * Date-only values such as "2026-12-14" are calendar dates, not UTC midnight,
 * so they render as "Dec 14 ET" and never slip back to "Dec 13, 07:00 PM".
 * Zone-less date-times ("2026-12-18T06:24") are ET wall-clock times, the same
 * rule lib/alertTriage.js uses for alert age. Values with Z or an offset are
 * exact instants and are converted to ET. Every label ends in " ET".
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.OverclawET = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  var TZ = 'America/New_York';
  var MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

  var partsFmt = new Intl.DateTimeFormat('en-US', {
    timeZone: TZ, hourCycle: 'h23',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  });

  function etParts(ms) {
    var o = {};
    partsFmt.formatToParts(new Date(ms)).forEach(function (p) {
      if (p.type !== 'literal') o[p.type] = Number(p.value);
    });
    return o;
  }

  function tzOffsetMs(ms) {
    var p = etParts(ms);
    return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(ms / 1000) * 1000;
  }

  /** ET wall-clock time to epoch ms (two passes for DST). */
  function etWallToMs(y, mo, d, h, mi, s) {
    var guess = Date.UTC(y, mo - 1, d, h, mi, s);
    var ms = guess - tzOffsetMs(guess);
    return guess - tzOffsetMs(ms);
  }

  function validDay(y, mo, d) {
    if (mo < 1 || mo > 12 || d < 1 || d > 31) return false;
    var t = new Date(Date.UTC(y, mo - 1, d));
    return t.getUTCMonth() === mo - 1 && t.getUTCDate() === d;
  }

  /**
   * Parse an alert date. Returns { ms, precision } with precision 'day' or
   * 'time', or null when the value cannot be read.
   */
  function parseAlertDate(value) {
    if (value == null) return null;
    if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : { ms: value.getTime(), precision: 'time' };
    if (typeof value === 'number') return Number.isFinite(value) ? { ms: value, precision: 'time' } : null;
    var raw = String(value).trim().replace(/^["']+|["']+$/g, '');
    if (!raw) return null;
    var m = raw.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (m) {
      if (!validDay(+m[1], +m[2], +m[3])) return null;
      return { ms: etWallToMs(+m[1], +m[2], +m[3], 12, 0, 0), precision: 'day', y: +m[1], mo: +m[2], d: +m[3] };
    }
    m = raw.match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{1,2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?\s*(Z|[+-]\d{2}:?\d{2})?$/i);
    if (m) {
      var y = +m[1], mo = +m[2], d = +m[3], h = +m[4], mi = +m[5], s = +(m[6] || 0), zone = m[7];
      if (!validDay(y, mo, d) || h > 23 || mi > 59 || s > 59) return null;
      if (!zone) return { ms: etWallToMs(y, mo, d, h, mi, s), precision: 'time' };
      var pad = function (n) { return (n < 10 ? '0' : '') + n; };
      var iso = y + '-' + pad(mo) + '-' + pad(d) + 'T' + pad(h) + ':' + pad(mi) + ':' + pad(s);
      iso += /^z$/i.test(zone) ? 'Z' : (zone.indexOf(':') >= 0 ? zone : zone.slice(0, 3) + ':' + zone.slice(3));
      var zms = Date.parse(iso);
      return Number.isNaN(zms) ? null : { ms: zms, precision: 'time' };
    }
    var ms = Date.parse(raw);
    return Number.isNaN(ms) ? null : { ms: ms, precision: 'time' };
  }

  function hour12(h) {
    var suffix = h >= 12 ? 'PM' : 'AM';
    var hh = h % 12;
    if (hh === 0) hh = 12;
    return (hh < 10 ? '0' : '') + hh + ':' + suffix;
  }

  /**
   * ET label for an alert date.
   *  - date-only: "Dec 14 ET"
   *  - with time: "Dec 18, 06:24 AM ET"
   *  - empty: the fallback (default "never"); unreadable: the raw text.
   */
  function formatAlertET(value, fallback) {
    if (value == null || String(value).trim() === '') return fallback === undefined ? 'never' : fallback;
    var t = parseAlertDate(value);
    if (!t) return String(value);
    if (t.precision === 'day') return MONTHS[t.mo - 1] + ' ' + t.d + ' ET';
    var p = etParts(t.ms);
    var hm = hour12(p.hour);
    return MONTHS[p.month - 1] + ' ' + p.day + ', ' + hm.replace(/:(AM|PM)$/, ':' + String(p.minute < 10 ? '0' : '') + p.minute + ' $1') + ' ET';
  }

  return { TZ: TZ, parseAlertDate: parseAlertDate, formatAlertET: formatAlertET, etWallToMs: etWallToMs };
});
