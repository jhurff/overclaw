/* WCAG 2 contrast helpers and a hue-preserving clamp.
 * Loaded in the browser as window.OCContrast, and required from Node as
 * lib/contrast.js (a re-export of this file). */
(function (root, factory) {
  var exp = factory();
  if (typeof module === 'object' && module.exports) module.exports = exp;
  if (typeof root === 'object') root.OCContrast = exp;
})(typeof window !== 'undefined' ? window : typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  var AA_TEXT = 4.5;
  var AA_UI = 3;

  function parseColor(value) {
    var s = String(value || '').trim();
    var hex = s.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
    if (hex) {
      var h = hex[1];
      if (h.length === 3) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
      return {
        r: parseInt(h.slice(0, 2), 16) / 255,
        g: parseInt(h.slice(2, 4), 16) / 255,
        b: parseInt(h.slice(4, 6), 16) / 255,
        a: 1,
      };
    }
    var rgb = s.match(/^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)$/i);
    if (rgb) {
      return {
        r: Number(rgb[1]) / 255,
        g: Number(rgb[2]) / 255,
        b: Number(rgb[3]) / 255,
        a: rgb[4] == null ? 1 : Number(rgb[4]),
      };
    }
    return null;
  }

  function composite(fg, bg) {
    var a = fg.a;
    return {
      r: fg.r * a + bg.r * (1 - a),
      g: fg.g * a + bg.g * (1 - a),
      b: fg.b * a + bg.b * (1 - a),
      a: 1,
    };
  }

  function channelLum(c) {
    return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  }

  function relativeLuminance(color) {
    return 0.2126 * channelLum(color.r) + 0.7152 * channelLum(color.g) + 0.0722 * channelLum(color.b);
  }

  function contrastRatio(fg, bg) {
    var a = relativeLuminance(fg);
    var b = relativeLuminance(bg);
    var lighter = Math.max(a, b);
    var darker = Math.min(a, b);
    return (lighter + 0.05) / (darker + 0.05);
  }

  function contrast(foreground, background) {
    var fg = typeof foreground === 'string' ? parseColor(foreground) : foreground;
    var bg = typeof background === 'string' ? parseColor(background) : background;
    if (!fg || !bg) return null;
    var opaqueBg = bg.a < 1 ? composite(bg, { r: 0, g: 0, b: 0, a: 1 }) : bg;
    var painted = fg.a < 1 ? composite(fg, opaqueBg) : fg;
    return contrastRatio(painted, opaqueBg);
  }

  function toHex(color) {
    var c = typeof color === 'string' ? parseColor(color) : color;
    if (!c) return null;
    function h(n) {
      var v = Math.round(Math.min(1, Math.max(0, n)) * 255);
      return (v < 16 ? '0' : '') + v.toString(16);
    }
    return '#' + h(c.r) + h(c.g) + h(c.b);
  }

  function rgbToHsl(c) {
    var r = c.r, g = c.g, b = c.b;
    var max = Math.max(r, g, b), min = Math.min(r, g, b);
    var l = (max + min) / 2;
    if (max === min) return { h: 0, s: 0, l: l };
    var d = max - min;
    var s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    var h;
    if (max === r) h = ((g - b) / d + (g < b ? 6 : 0)) / 6;
    else if (max === g) h = ((b - r) / d + 2) / 6;
    else h = ((r - g) / d + 4) / 6;
    return { h: h, s: s, l: l };
  }

  function hslToColor(h, s, l) {
    if (s === 0) return { r: l, g: l, b: l, a: 1 };
    function hue2rgb(p, q, t) {
      if (t < 0) t += 1;
      if (t > 1) t -= 1;
      if (t < 1 / 6) return p + (q - p) * 6 * t;
      if (t < 1 / 2) return q;
      if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
      return p;
    }
    var q = l < 0.5 ? l * (1 + s) : l + s - l * s;
    var p = 2 * l - q;
    return { r: hue2rgb(p, q, h + 1 / 3), g: hue2rgb(p, q, h), b: hue2rgb(p, q, h - 1 / 3), a: 1 };
  }

  function contrastAtL(hsl, l, bg) {
    return contrastRatio(hslToColor(hsl.h, hsl.s, l), bg);
  }

  /**
   * Keep the hue of `foreground` and move its lightness (darker or lighter,
   * whichever is a smaller change) until contrast against `background` is at
   * least minRatio. Returns a #rrggbb string. If the color already meets the
   * ratio it is returned unchanged (normalized). Returns null if the inputs
   * cannot be parsed.
   */
  function clampToContrast(foreground, background, minRatio) {
    if (minRatio == null) minRatio = AA_TEXT;
    var fg = typeof foreground === 'string' ? parseColor(foreground) : foreground;
    var bgIn = typeof background === 'string' ? parseColor(background) : background;
    if (!fg || !bgIn) return null;
    var bg = bgIn.a < 1 ? composite(bgIn, { r: 0, g: 0, b: 0, a: 1 }) : bgIn;
    var painted = fg.a < 1 ? composite(fg, bg) : fg;
    if (contrastRatio(painted, bg) + 1e-9 >= minRatio) return toHex(painted);
    var hsl = rgbToHsl(painted);

    function meet(towards) {
      if (contrastAtL(hsl, towards, bg) + 1e-9 < minRatio) return null;
      var lo = Math.min(hsl.l, towards);
      var hi = Math.max(hsl.l, towards);
      var goingLight = towards > hsl.l;
      for (var i = 0; i < 24; i++) {
        var mid = (lo + hi) / 2;
        if (contrastAtL(hsl, mid, bg) + 1e-9 >= minRatio) {
          if (goingLight) hi = mid; else lo = mid;
        } else {
          if (goingLight) lo = mid; else hi = mid;
        }
      }
      var L = goingLight ? hi : lo;
      return { color: hslToColor(hsl.h, hsl.s, L), l: L, delta: Math.abs(L - hsl.l) };
    }

    var dark = meet(0);
    var light = meet(1);
    var pick = dark && light ? (dark.delta <= light.delta ? dark : light) : (dark || light);

    function hexMeeting(towards) {
      // Walk lightness toward the extreme and snap to 8-bit hex, so rounding
      // cannot leave the published color just under the ratio.
      var lo = towards === 0 ? 0 : hsl.l;
      var hi = towards === 1 ? 1 : hsl.l;
      var goingLight = towards > hsl.l;
      var best = null;
      var L = goingLight ? hi : lo;
      // Start at the float solution (or the extreme) and inch outward if hex rounding dropped us under.
      if (pick && ((towards === 0 && pick.l <= hsl.l) || (towards === 1 && pick.l >= hsl.l))) L = pick.l;
      for (var step = 0; step < 32; step++) {
        var hex = toHex(hslToColor(hsl.h, hsl.s, L));
        var r = contrast(hex, toHex(bg));
        if (r != null && r + 1e-9 >= minRatio) { best = hex; break; }
        if (goingLight) {
          L = Math.min(1, L + 1 / 255);
          if (L >= 1) { hex = toHex(hslToColor(hsl.h, hsl.s, 1)); if (contrast(hex, toHex(bg)) + 1e-9 >= minRatio) best = hex; break; }
        } else {
          L = Math.max(0, L - 1 / 255);
          if (L <= 0) { hex = toHex(hslToColor(hsl.h, hsl.s, 0)); if (contrast(hex, toHex(bg)) + 1e-9 >= minRatio) best = hex; break; }
        }
      }
      return best;
    }

    if (pick) {
      var hexed = hexMeeting(pick.l >= hsl.l ? 1 : 0);
      if (hexed) return hexed;
      // The closer direction failed after rounding; try the other end.
      var other = hexMeeting(pick.l >= hsl.l ? 0 : 1);
      if (other) return other;
    }

    // Last resort if a mid-grey background can meet the ratio with neither
    // a saturated black nor a saturated white at this hue: use black or white.
    var black = { r: 0, g: 0, b: 0, a: 1 };
    var white = { r: 1, g: 1, b: 1, a: 1 };
    return contrastRatio(black, bg) >= contrastRatio(white, bg) ? '#000000' : '#ffffff';
  }

  /** Black or white, whichever meets minRatio on this background (or the stronger of the two). */
  function inkColor(background, minRatio) {
    if (minRatio == null) minRatio = AA_TEXT;
    var bgIn = typeof background === 'string' ? parseColor(background) : background;
    if (!bgIn) return null;
    var bg = bgIn.a < 1 ? composite(bgIn, { r: 0, g: 0, b: 0, a: 1 }) : bgIn;
    var black = contrastRatio({ r: 0, g: 0, b: 0, a: 1 }, bg);
    var white = contrastRatio({ r: 1, g: 1, b: 1, a: 1 }, bg);
    if (black >= minRatio && white >= minRatio) return black >= white ? '#000000' : '#ffffff';
    if (black >= minRatio) return '#000000';
    if (white >= minRatio) return '#ffffff';
    return black >= white ? '#000000' : '#ffffff';
  }

  function cardBackground() {
    if (typeof window === 'undefined' || !window.getComputedStyle) return null;
    var token = (typeof window.ocToken === 'function' && window.ocToken('--oc-bg-card')) || '';
    if (parseColor(token)) return token;
    var el = document.documentElement;
    var css = window.getComputedStyle(el).getPropertyValue('--oc-bg-card');
    if (parseColor((css || '').trim())) return css.trim();
    return window.getComputedStyle(document.body).backgroundColor;
  }

  function isSvgPaint(el) {
    return el && el.namespaceURI === 'http://www.w3.org/2000/svg';
  }

  function resolvePaint(value) {
    var s = String(value || '').trim();
    var m = s.match(/^var\((--[a-z0-9-]+)/i);
    if (m) {
      var tok = (typeof window !== 'undefined' && typeof window.ocToken === 'function' && window.ocToken(m[1])) || '';
      if (parseColor(tok)) return tok;
      if (typeof window !== 'undefined' && window.getComputedStyle) {
        var css = window.getComputedStyle(document.documentElement).getPropertyValue(m[1]);
        if (parseColor((css || '').trim())) return (css || '').trim();
      }
    }
    return s;
  }

  function tokenColor(name) {
    var tok = (typeof window !== 'undefined' && typeof window.ocToken === 'function' && window.ocToken(name)) || '';
    if (parseColor(tok)) return tok;
    if (typeof window !== 'undefined' && window.getComputedStyle) {
      var css = (window.getComputedStyle(document.documentElement).getPropertyValue(name) || '').trim();
      if (parseColor(css)) return css;
    }
    return null;
  }

  /** Ink that meets minRatio on every given background (table rows alternate card and sunken). */
  function clampToSurfaces(ink, surfaces, minRatio) {
    if (minRatio == null) minRatio = AA_TEXT;
    var cur = ink;
    for (var pass = 0; pass < 3; pass++) {
      var ok = true;
      for (var i = 0; i < surfaces.length; i++) {
        var r = contrast(cur, surfaces[i]);
        if (r == null || r + 1e-9 < minRatio) {
          ok = false;
          cur = clampToContrast(cur, surfaces[i], minRatio) || cur;
        }
      }
      if (ok) return cur;
    }
    // One hue cannot satisfy every surface: use black or white, whichever is strongest on the worst one.
    var best = null;
    ['#000000', '#ffffff'].forEach(function (c) {
      var worst = Infinity;
      for (var i = 0; i < surfaces.length; i++) {
        var r = contrast(c, surfaces[i]);
        if (r != null && r < worst) worst = r;
      }
      if (!best || worst > best.worst) best = { c: c, worst: worst };
    });
    return best.c;
  }

  function recolorAgents() {
    var card = cardBackground();
    if (!card) return;
    var sunken = tokenColor('--oc-bg-sunken');
    var nodes = document.querySelectorAll('[data-oc-ink], [data-oc-fill]');
    for (var i = 0; i < nodes.length; i++) {
      var el = nodes[i];
      var inkRaw = el.getAttribute('data-oc-ink');
      var fillRaw = el.getAttribute('data-oc-fill');
      if (inkRaw) {
        var ink = el.hasAttribute('data-oc-rows') && sunken
          ? clampToSurfaces(resolvePaint(inkRaw), [card, sunken], AA_TEXT)
          : clampToContrast(resolvePaint(inkRaw), card, AA_TEXT);
        if (ink) {
          if (isSvgPaint(el)) {
            el.setAttribute('fill', ink);
            if (el.tagName.toLowerCase() === 'line') el.setAttribute('stroke', ink);
          } else {
            el.style.color = ink;
          }
        }
      }
      if (fillRaw) {
        var fill = clampToContrast(resolvePaint(fillRaw), card, AA_UI);
        if (fill) {
          if (isSvgPaint(el)) el.setAttribute('fill', fill);
          else el.style.background = fill;
          var letter = inkColor(fill, AA_TEXT);
          if (letter && !isSvgPaint(el)) el.style.color = letter;
        }
      }
    }
  }

  if (typeof document !== 'undefined' && document.addEventListener) {
    document.addEventListener('oc-theme-applied', function () { recolorAgents(); });
  }

  return {
    parseColor: parseColor,
    composite: composite,
    relativeLuminance: relativeLuminance,
    contrastRatio: contrastRatio,
    contrast: contrast,
    toHex: toHex,
    rgbToHsl: rgbToHsl,
    clampToContrast: clampToContrast,
    clampToSurfaces: clampToSurfaces,
    inkColor: inkColor,
    cardBackground: cardBackground,
    resolvePaint: resolvePaint,
    recolorAgents: recolorAgents,
    AA_TEXT: AA_TEXT,
    AA_UI: AA_UI,
  };
});
