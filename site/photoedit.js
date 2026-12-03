/* How a photo is placed on a calendar page, in the browser: the same framing, rotation,
   zoom and tone sums as kit/backgrounds.py, so what the photo editor shows is what prints.
   Pure maths plus small canvas helpers; no page DOM. */
"use strict";
(function (root) {
  // trim size and bleed in points: kit/build.py PAPERS and LAYOUT
  const PAPERS = { ISO: { wall: [841.89, 1190.55, 8.5], desk: [595.28, 419.53, 8.5] },
    US: { wall: [792, 1224, 9], desk: [612, 396, 9] } };
  const WALL_PHOTO = 0.5, DESK_PANEL = 0.46;
  const TONE = { exposure: 0, black: 0, contrast: 0, warmth: 0, saturation: 1 };

  /** The rectangle the photo is fitted to (build.background), in points with bleed,
      the whole page, and the printed width in inches for the sharpness check. */
  function zone(format, paper, slot) {
    const [tw, th, b] = PAPERS[paper][format];
    const page = { w: tw + 2 * b, h: th + 2 * b };
    if (slot === "cover") return { w: page.w, h: page.h, kind: "cover", page, inchW: tw / 72 };
    if (format === "wall") return { w: page.w, h: b + th * WALL_PHOTO, kind: "wall", page, inchW: tw / 72 };
    return { w: b + tw * DESK_PANEL, h: page.h, kind: "desk", page, inchW: (tw * DESK_PANEL) / 72 };
  }

  /* ------------------------------------------------------------ tone */
  const toneChanged = (a) => !!a && Object.keys(TONE).some((k) => Math.abs((a[k] ?? TONE[k]) - TONE[k]) > 1e-3);
  /** backgrounds.tone_lut: one table per channel (R, G, B). */
  function toneLUT(a) {
    const e = +a.exposure || 0, bp = Math.min(0.9, Math.max(0, +a.black || 0)), c = +a.contrast || 0, w = +a.warmth || 0;
    const gain = 2 ** e;
    return [1 + 0.25 * w, 1, 1 - 0.25 * w].map((mult) => {
      const t = new Uint8ClampedArray(256);
      for (let i = 0; i < 256; i++) {
        let x = (i / 255) * gain * mult;
        x = (x - bp) / (1 - bp);
        x = (x - 0.5) * (1 + c) + 0.5;
        t[i] = Math.round(Math.min(1, Math.max(0, x)) * 255);
      }
      return t;
    });
  }
  /** backgrounds.apply_tone on an ImageData, in place: the tables, then PIL's
      ImageEnhance.Color (a blend with the image's own grey, luma 0.299/0.587/0.114). */
  function applyTone(data, a) {
    if (!toneChanged(a)) return data;
    const [R, G, B] = toneLUT(a), d = data.data, s = a.saturation ?? 1;
    const sat = Math.abs(s - 1) > 1e-3;
    for (let i = 0; i < d.length; i += 4) {
      let r = R[d[i]], g = G[d[i + 1]], b = B[d[i + 2]];
      if (sat) {
        const L = (r * 19595 + g * 38470 + b * 7471 + 0x8000) >> 16;
        r = L + s * (r - L); g = L + s * (g - L); b = L + s * (b - L);
        r = r <= 0 ? 0 : r >= 255 ? 255 : r | 0; g = g <= 0 ? 0 : g >= 255 ? 255 : g | 0; b = b <= 0 ? 0 : b >= 255 ? 255 : b | 0;
      }
      d[i] = r; d[i + 1] = g; d[i + 2] = b;
    }
    return data;
  }

  /* ------------------------------------------------------------ rotation */
  const norm180 = (a) => ((((+a || 0) + 180) % 360) + 360) % 360 - 180;
  /** The angle orient() applies for a rotate setting (number, "auto" with the picture's
      precomputed galaxy axis [theta, elongation], or none). */
  function angleFor(rotate, axis, zw, zh) {
    if (!rotate) return 0;
    if (rotate === "auto") {
      if (!axis || axis[1] < 1.5) return 0;
      const a = ((((axis[0] + (zh > zw ? 90 : 0) + 90) % 180) + 180) % 180) - 90;
      return Math.abs(a) < 4 ? 0 : a;
    }
    const a = norm180(rotate);
    return Math.abs(a) < 0.05 ? 0 : a;
  }
  const quarter = (a) => Math.abs(Math.abs(a) - 90) < 0.05 || Math.abs(Math.abs(a) - 180) < 0.05;
  /** orient(): the image rotated by `ang` (counter-clockwise, expanded), and the largest
      centred box with the zone's shape that has no empty corners, in that frame. */
  function orientBox(sw, sh, ang, r) {
    if (!ang) return { W: sw, H: sh, box: [0, 0, sw, sh] };
    if (quarter(ang)) {
      const turn = Math.abs(Math.abs(ang) - 90) < 0.05;
      return { W: turn ? sh : sw, H: turn ? sw : sh, box: [0, 0, turn ? sh : sw, turn ? sw : sh] };
    }
    const a = (Math.abs(ang) * Math.PI) / 180;
    const W = Math.ceil(sw * Math.abs(Math.cos(a)) + sh * Math.abs(Math.sin(a)));
    const H = Math.ceil(sw * Math.abs(Math.sin(a)) + sh * Math.abs(Math.cos(a)));
    let lo = 0, hi = Math.min(W, H * r);
    for (let k = 0; k < 40; k++) {
      const w = (lo + hi) / 2, h = w / r;
      let ok = true;
      for (const [dx, dy] of [[w / 2, h / 2], [w / 2, -h / 2]]) {
        const x = Math.abs(dx * Math.cos(a) - dy * Math.sin(a)), y = Math.abs(dx * Math.sin(a) + dy * Math.cos(a));
        if (x > sw / 2 || y > sh / 2) ok = false;
      }
      if (ok) lo = w; else hi = w;
    }
    const w = lo, h = lo / r;
    return { W, H, box: [Math.round(W / 2 - w / 2), Math.round(H / 2 - h / 2), Math.round(w), Math.round(h)] };
  }

  /* ------------------------------------------------------------ framing */
  /** cover_fit(): the part of a sw x sh image that fills a W x H area, centred on the
      focus (0..1 of the image) and clamped to the image, after zooming in. */
  function coverWindow(sw, sh, W, H, focus, zoom = 1) {
    const s = Math.max(W / sw, H / sh) * Math.max(1, zoom || 1);
    const nw = Math.max(W, Math.round(sw * s)), nh = Math.max(H, Math.round(sh * s));
    const x = Math.min(Math.max(0, Math.round(focus[0] * nw - W / 2)), nw - W);
    const y = Math.min(Math.max(0, Math.round(focus[1] * nh - H / 2)), nh - H);
    return [(x * sw) / nw, (y * sh) / nh, (W * sw) / nw, (H * sh) / nh];
  }
  /** band_window() for ordinary pictures: the central 1/zoom of the width, rows on the subject. */
  function bandWindow(sw, sh, focus, outW, outH, zoom = 1) {
    const cw = sw / Math.max(1, zoom || 1);
    const x0 = Math.min(Math.max(0, focus[0] * sw - cw / 2), sw - cw);
    const ch = Math.min(sh, (cw * outH) / outW);
    const cy = Math.min(Math.max(focus[1] * sh, ch / 2), sh - ch / 2);
    const y0 = Math.min(Math.max(0, cy - ch / 2), sh - ch);
    return { box: [x0, y0, cw, ch], h: Math.max(8, Math.round((outW * ch) / cw)) };
  }
  /** Where the focus can go: with the window this size, centring past these limits
      changes nothing (cover_fit clamps), so the editor keeps the focus inside them. */
  function focusRange(sw, sh, W, H, zoom = 1) {
    const [, , ww, wh] = coverWindow(sw, sh, W, H, [0.5, 0.5], zoom);
    return { x: [ww / sw / 2, 1 - ww / sw / 2], y: [wh / sh / 2, 1 - wh / sh / 2], fw: ww / sw, fh: wh / sh };
  }

  /* ------------------------------------------------------------ automatic framing */
  function lumGrid(src, max) {
    const s = Math.min(1, max / Math.max(src.width, src.height));
    const w = Math.max(1, Math.round(src.width * s)), h = Math.max(1, Math.round(src.height * s));
    const c = document.createElement("canvas");
    c.width = w; c.height = h;
    const x = c.getContext("2d", { willReadFrequently: true });
    x.drawImage(src, 0, 0, w, h);
    const d = x.getImageData(0, 0, w, h).data, L = new Float32Array(w * h);
    for (let i = 0, j = 0; j < L.length; i += 4, j++) L[j] = d[i] * 0.2126 + d[i + 1] * 0.7152 + d[i + 2] * 0.0722;
    return { L, w, h };
  }
  /** Gaussian blur, three box passes each way (close to scipy's gaussian_filter). */
  function blur(L, w, h, sigma) {
    const n = 3, wIdeal = Math.sqrt((12 * sigma * sigma) / n + 1);
    let wl = Math.floor(wIdeal); if (wl % 2 === 0) wl--;
    const m = Math.round((12 * sigma * sigma - n * wl * wl - 4 * n * wl - 3 * n) / (-4 * wl - 4));
    let a = Float32Array.from(L), b = new Float32Array(L.length);
    for (let p = 0; p < n; p++) {
      const r = ((p < m ? wl : wl + 2) - 1) / 2;
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        let s = 0, c = 0;
        for (let k = -r; k <= r; k++) { const xx = Math.min(w - 1, Math.max(0, x + k)); s += a[y * w + xx]; c++; }
        b[y * w + x] = s / c;
      }
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        let s = 0, c = 0;
        for (let k = -r; k <= r; k++) { const yy = Math.min(h - 1, Math.max(0, y + k)); s += b[yy * w + x]; c++; }
        a[y * w + x] = s / c;
      }
    }
    return a;
  }
  const pct = (L, q) => { const s = Float32Array.from(L).sort(); return s[Math.min(s.length - 1, Math.floor((q / 100) * (s.length - 1)))]; };
  /** best_window(): centre of the W x H window that holds the most extended light. */
  function bestWindow(src, W, H) {
    const sw = src.width, sh = src.height;
    const sc = Math.max(W / sw, H / sh);
    const cw = Math.min(1, W / (sw * sc)), ch = Math.min(1, H / (sh * sc));
    if (cw > 0.97 && ch > 0.97) return [0.5, 0.5];
    const fx0 = cw > 0.6 ? 0.5 : null, fy0 = ch > 0.6 ? 0.5 : null;
    if (fx0 != null && fy0 != null) return [fx0, fy0];
    const g = lumGrid(src, 256);
    let L = blur(g.L, g.w, g.h, Math.max(1.5, 0.02 * Math.min(g.w, g.h)));
    const p30 = pct(L, 30);
    L = L.map((v) => Math.max(0, v - p30) ** 1.3);
    const ww = g.w, hh = g.h, bw = Math.max(1, Math.round(cw * ww)), bh = Math.max(1, Math.round(ch * hh));
    const I = new Float64Array((ww + 1) * (hh + 1));
    for (let y = 1; y <= hh; y++) {
      let row = 0;
      for (let x = 1; x <= ww; x++) { row += L[(y - 1) * ww + x - 1]; I[y * (ww + 1) + x] = I[(y - 1) * (ww + 1) + x] + row; }
    }
    let best = -1, bx = 0, by = 0;
    for (let y = 0; y + bh <= hh; y++) for (let x = 0; x + bw <= ww; x++) {
      const S = I[(y + bh) * (ww + 1) + x + bw] - I[y * (ww + 1) + x + bw] - I[(y + bh) * (ww + 1) + x] + I[y * (ww + 1) + x];
      const cx = (x + bw / 2) / ww - 0.5, cy = (y + bh / 2) / hh - 0.5;
      const v = S * (1 - 0.9 * (cx * cx + cy * cy));
      if (v > best) { best = v; bx = x; by = y; }
    }
    return [fx0 ?? (bx + bw / 2) / ww, fy0 ?? (by + bh / 2) / hh];
  }
  /** auto_focus(): centroid of the brightest extended light (for panoramas). */
  function autoFocus(src) {
    const g = lumGrid(src, 384);
    const L = blur(g.L, g.w, g.h, Math.max(2, 0.04 * Math.min(g.w, g.h)));
    const thr = pct(L, 98.5);
    let sx = 0, sy = 0, sw = 0;
    for (let i = 0; i < L.length; i++) if (L[i] >= thr) { const w = L[i] - thr + 1e-3; sx += (i % g.w) * w; sy += Math.floor(i / g.w) * w; sw += w; }
    return sw ? [sx / sw / g.w, sy / sw / g.h] : [0.5, 0.5];
  }

  /* ------------------------------------------------------------ drawing */
  /** A canvas copy of `img` (longest side `max`) with the tone settings applied.
      Returns null for the tone step if the image can't be read (another site's picture). */
  function toned(img, tone, max = 1600) {
    const s = Math.min(1, max / Math.max(img.naturalWidth || img.width, img.naturalHeight || img.height));
    const c = document.createElement("canvas");
    c.width = Math.max(1, Math.round((img.naturalWidth || img.width) * s));
    c.height = Math.max(1, Math.round((img.naturalHeight || img.height) * s));
    const x = c.getContext("2d", { willReadFrequently: true });
    x.drawImage(img, 0, 0, c.width, c.height);
    c.toneOK = true;
    if (toneChanged(tone)) {
      try { x.putImageData(applyTone(x.getImageData(0, 0, c.width, c.height), tone), 0, 0); }
      catch (e) { c.toneOK = false; }
    }
    return c;
  }
  /** The source rotated by `ang` degrees counter-clockwise (expanded, black corners). */
  function rotated(src, ang) {
    if (!ang) return src;
    const { W, H } = orientBox(src.width, src.height, ang, 1);
    const c = document.createElement("canvas");
    c.width = W; c.height = H;
    const x = c.getContext("2d");
    x.translate(W / 2, H / 2);
    x.rotate((-ang * Math.PI) / 180);
    x.drawImage(src, -src.width / 2, -src.height / 2);
    return c;
  }
  /** Everything about how the photo sits in the zone, resolved: the oriented source,
      its crop box, the focus actually used, and the window drawn. */
  /** `cache` (optional, one per source canvas) keeps the rotated copy and the automatic
      focus between calls, so dragging and zooming only redraw. */
  function layout(src, z, p, cache) {
    const c = cache || {};
    if (c.src !== src) { for (const k of Object.keys(c)) delete c[k]; c.src = src; }
    if (p.fit === "band") {
      const outW = z.w, outH = z.kind === "desk" ? z.h * 0.7 : z.h * 0.74;
      const zoom = z.kind === "desk" ? Math.max(p.zoom || 1, 2.4) : p.zoom || 1;
      const f = p.focus || c.bandAuto || (c.bandAuto = autoFocus(src));
      const bw = bandWindow(src.width, src.height, f, outW, outH, zoom);
      return { band: true, src, box: [0, 0, src.width, src.height], focus: f, auto: !p.focus, win: bw.box, bandH: bw.h,
        centreY: z.kind === "desk" ? z.h * 0.42 : z.h * 0.5, zoom };
    }
    const ang = p.angle || 0, key = `${ang}|${(z.w / z.h).toFixed(5)}`;
    if (c.key !== key) {
      c.key = key; c.R = rotated(src, ang); c.ob = orientBox(src.width, src.height, ang, z.w / z.h); c.auto = null;
    }
    const [bx, by, bw, bh] = c.ob.box;
    let f = p.focus;
    if (!f) {
      if (!c.auto) {
        const crop = document.createElement("canvas");
        crop.width = Math.max(1, bw); crop.height = Math.max(1, bh);
        crop.getContext("2d").drawImage(c.R, bx, by, bw, bh, 0, 0, bw, bh);
        c.auto = bestWindow(crop, z.w, z.h);
      }
      f = c.auto;
    }
    const win = coverWindow(bw, bh, z.w, z.h, f, p.zoom || 1);
    return { band: false, src: c.R, box: c.ob.box, focus: f, auto: !p.focus, win, zoom: p.zoom || 1 };
  }
  /** Draw the photo into a canvas the zone's shape (cw x ch pixels). */
  function draw(ctx, L, z, cw, ch) {
    ctx.fillStyle = "#07090F";
    ctx.fillRect(0, 0, cw, ch);
    const k = cw / z.w;
    if (L.band) {
      const [x, y, w, h] = L.win, bh = L.bandH * k, top = Math.max(0, Math.round(L.centreY * k - bh / 2));
      ctx.drawImage(L.src, x, y, w, h, 0, top, cw, bh);
      const f = Math.max(8, bh * 0.24);  // the soft top and bottom edges of a band
      for (const [y0, y1] of [[top, top + f], [top + bh, top + bh - f]]) {
        const g = ctx.createLinearGradient(0, y0, 0, y1);
        g.addColorStop(0, "rgba(7,9,15,1)"); g.addColorStop(1, "rgba(7,9,15,0)");
        ctx.fillStyle = g; ctx.fillRect(0, Math.min(y0, y1), cw, Math.abs(y1 - y0));
      }
      return;
    }
    const [bx, by] = L.box, [x, y, w, h] = L.win;
    ctx.drawImage(L.src, bx + x, by + y, w, h, 0, 0, cw, ch);
  }
  /** Printed sharpness: source pixels across the printed width of the zone. */
  function ppi(L, z, fullW, srcW) {
    return (L.win[2] * (fullW / srcW)) / z.inchW;  // full-size pixels across the printed width
  }

  const api = { PAPERS, TONE, zone, toneChanged, toneLUT, applyTone, angleFor, orientBox, coverWindow, bandWindow,
    focusRange, bestWindow, autoFocus, toned, rotated, layout, draw, ppi, norm180 };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.PhotoEdit = api;
})(typeof self !== "undefined" ? self : this);
