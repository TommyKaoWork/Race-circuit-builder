'use strict';
/* ============================================================
   Circuit Builder - makes circuit files for the RacingLapTimer
   (RGB timer and the old timer). No libraries: a small map
   engine, the circuit editor, the timer's corner method, and
   CSV / KML export in the timer's exact format.
   ============================================================ */

const D2R = Math.PI / 180, R2D = 180 / Math.PI, TILE = 256;
const MAX_POINTS = 200;            // the timer keeps 200 points per circuit

// ── Map layers ──────────────────────────────────────────────
const LAYERS = {
  sat: { url: (z, x, y) => `https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/${z}/${y}/${x}`,
         max: 19, attrib: 'Imagery © Esri, Maxar, Earthstar Geographics' },
  map: { url: (z, x, y) => `https://tile.openstreetmap.org/${z}/${x}/${y}.png`,
         max: 19, attrib: '© OpenStreetMap contributors' },
};

// ── Web Mercator ────────────────────────────────────────────
function toWorld(lat, lng, z) {
  const s = TILE * Math.pow(2, z);
  const sin = Math.sin(Math.max(-85.05, Math.min(85.05, lat)) * D2R);
  return [(lng + 180) / 360 * s, (0.5 - Math.log((1 + sin) / (1 - sin)) / (4 * Math.PI)) * s];
}
function fromWorld(x, y, z) {
  const s = TILE * Math.pow(2, z);
  const n = Math.PI - 2 * Math.PI * y / s;
  return [R2D * Math.atan(0.5 * (Math.exp(n) - Math.exp(-n))), x / s * 360 - 180];
}
// local metres around a reference point (x east, y north)
function makeLocal(lat0, lng0) {
  const kx = Math.cos(lat0 * D2R) * 111320, ky = 111320;
  return {
    xy: (p) => [(p.lng - lng0) * kx, (p.lat - lat0) * ky],
    ll: (x, y) => ({ lat: lat0 + y / ky, lng: lng0 + x / kx }),
  };
}
function distM(a, b) {
  const kx = Math.cos((a.lat + b.lat) * 0.5 * D2R) * 111320;
  return Math.hypot((a.lng - b.lng) * kx, (a.lat - b.lat) * 111320);
}

// ── Map view ────────────────────────────────────────────────
class MapView {
  constructor(canvas) {
    this.cv = canvas; this.ctx = canvas.getContext('2d');
    this.lat = 25.03; this.lng = 121.56; this.zoom = 12;
    this.layer = 'sat';
    this.tiles = new Map();         // "layer/z/x/y" -> {img, ok, t}
    this.pointers = new Map();
    this.onDraw = null;             // (ctx, view) overlays
    this.onTap = null;              // (latlng, x, y)
    this.hitTest = null;            // (x, y) -> item | null
    this.onDragStart = null; this.onDrag = null; this.onDragEnd = null;
    this.dirty = true;
    this.resize();
    window.addEventListener('resize', () => this.resize());
    const c = this.cv;
    c.addEventListener('pointerdown', (e) => this.down(e));
    c.addEventListener('pointermove', (e) => this.move(e));
    c.addEventListener('pointerup', (e) => this.up(e));
    c.addEventListener('pointercancel', (e) => this.up(e, true));
    c.addEventListener('wheel', (e) => { e.preventDefault();
      this.zoomAround(e.offsetX, e.offsetY, this.zoom - e.deltaY * 0.002); }, { passive: false });
    const loop = () => { if (this.dirty) { this.dirty = false; this.render(); } requestAnimationFrame(loop); };
    requestAnimationFrame(loop);
  }
  resize() {
    const r = window.devicePixelRatio || 1;
    this.w = window.innerWidth; this.h = window.innerHeight;
    this.cv.width = Math.round(this.w * r); this.cv.height = Math.round(this.h * r);
    this.dpr = r; this.dirty = true;
  }
  redraw() { this.dirty = true; }
  // screen <-> lat/lng
  toScreen(lat, lng) {
    const c = toWorld(this.lat, this.lng, this.zoom), p = toWorld(lat, lng, this.zoom);
    return [p[0] - c[0] + this.w / 2, p[1] - c[1] + this.h / 2];
  }
  toLatLng(x, y) {
    const c = toWorld(this.lat, this.lng, this.zoom);
    const ll = fromWorld(c[0] + x - this.w / 2, c[1] + y - this.h / 2, this.zoom);
    return { lat: ll[0], lng: ll[1] };
  }
  metresPerPx() { return 156543.03392 * Math.cos(this.lat * D2R) / Math.pow(2, this.zoom); }
  setView(lat, lng, zoom) { this.lat = lat; this.lng = lng; if (zoom != null) this.zoom = this.clampZ(zoom); this.dirty = true; }
  clampZ(z) { return Math.max(2, Math.min(22, z)); }
  zoomAround(x, y, z) {
    z = this.clampZ(z);
    const ll = this.toLatLng(x, y);
    this.zoom = z;
    const p = this.toScreen(ll.lat, ll.lng);              // keep that spot under the finger
    const c = toWorld(this.lat, this.lng, z);
    const n = fromWorld(c[0] + (p[0] - x), c[1] + (p[1] - y), z);
    this.lat = n[0]; this.lng = n[1]; this.dirty = true;
  }
  fitBounds(pts, padPx = 60) {
    if (!pts.length) return;
    let s = 90, n = -90, w = 180, e = -180;
    for (const p of pts) { s = Math.min(s, p.lat); n = Math.max(n, p.lat); w = Math.min(w, p.lng); e = Math.max(e, p.lng); }
    const top = 70, bottom = (parseInt(getComputedStyle(document.documentElement).getPropertyValue('--sheet-h')) || 220);
    const availW = this.w - 2 * padPx, availH = this.h - top - bottom - padPx;
    let z = 21;
    for (; z > 2; z -= 0.25) {
      const a = toWorld(n, w, z), b = toWorld(s, e, z);
      if (b[0] - a[0] <= availW && b[1] - a[1] <= availH) break;
    }
    this.zoom = z;
    const c = toWorld((s + n) / 2, (w + e) / 2, z);           // centre in the free area
    const ll = fromWorld(c[0], c[1] + (bottom - top) / 2, z);
    this.lat = ll[0]; this.lng = ll[1]; this.dirty = true;
  }

  // ── gestures ──
  down(e) {
    this.cv.setPointerCapture(e.pointerId);
    this.pointers.set(e.pointerId, { x: e.offsetX, y: e.offsetY });
    if (this.pointers.size === 1) {
      this.g = { mode: 'pan', x0: e.offsetX, y0: e.offsetY, t0: performance.now(), moved: false,
                 lastX: e.offsetX, lastY: e.offsetY };
      const hit = this.hitTest ? this.hitTest(e.offsetX, e.offsetY) : null;
      if (hit) { this.g.mode = 'item'; this.g.item = hit; }
    } else if (this.pointers.size === 2) {
      if (this.g && this.g.mode === 'item' && this.g.started && this.onDragEnd) this.onDragEnd(this.g.item);
      const [a, b] = [...this.pointers.values()];
      const mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2;
      this.g = { mode: 'pinch', d0: Math.hypot(a.x - b.x, a.y - b.y), z0: this.zoom,
                 anchor: this.toLatLng(mx, my), moved: true };
    }
  }
  move(e) {
    if (!this.pointers.has(e.pointerId)) return;
    this.pointers.set(e.pointerId, { x: e.offsetX, y: e.offsetY });
    const g = this.g; if (!g) return;
    if (g.mode === 'pinch' && this.pointers.size >= 2) {
      const [a, b] = [...this.pointers.values()];
      const d = Math.hypot(a.x - b.x, a.y - b.y), mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2;
      this.zoom = this.clampZ(g.z0 + Math.log2(d / Math.max(1, g.d0)));
      // put the anchor back under the fingers' midpoint
      const p = this.toScreen(g.anchor.lat, g.anchor.lng);
      const c = toWorld(this.lat, this.lng, this.zoom);
      const n = fromWorld(c[0] + (p[0] - mx), c[1] + (p[1] - my), this.zoom);
      this.lat = n[0]; this.lng = n[1]; this.dirty = true;
      return;
    }
    const dx = e.offsetX - g.x0, dy = e.offsetY - g.y0;
    if (!g.moved && Math.hypot(dx, dy) > 8) g.moved = true;
    if (!g.moved) return;
    if (g.mode === 'item') {
      if (!g.started) { g.started = true; if (this.onDragStart) this.onDragStart(g.item); }
      if (this.onDrag) this.onDrag(g.item, this.toLatLng(e.offsetX, e.offsetY), e.offsetX, e.offsetY);
      this.dirty = true;
    } else if (g.mode === 'pan') {
      const c = toWorld(this.lat, this.lng, this.zoom);
      const n = fromWorld(c[0] - (e.offsetX - g.lastX), c[1] - (e.offsetY - g.lastY), this.zoom);
      this.lat = n[0]; this.lng = n[1]; this.dirty = true;
    }
    g.lastX = e.offsetX; g.lastY = e.offsetY;
  }
  up(e, cancel) {
    this.pointers.delete(e.pointerId);
    const g = this.g;
    if (!g) return;
    if (g.mode === 'pinch') { if (this.pointers.size === 0) this.g = null; return; }
    if (g.mode === 'item' && g.started) { if (this.onDragEnd) this.onDragEnd(g.item); }
    else if (!cancel && !g.moved && performance.now() - g.t0 < 600 && this.onTap) {
      this.onTap(this.toLatLng(g.x0, g.y0), g.x0, g.y0, g.mode === 'item' ? g.item : null);
    }
    this.g = null; this.dirty = true;
  }

  // ── drawing ──
  render() {
    const ctx = this.ctx, r = this.dpr;
    ctx.setTransform(r, 0, 0, r, 0, 0);
    ctx.fillStyle = '#20242a'; ctx.fillRect(0, 0, this.w, this.h);
    this.drawTiles(ctx);
    if (this.onDraw) this.onDraw(ctx, this);
  }
  tile(z, x, y) {
    const L = LAYERS[this.layer], key = `${this.layer}/${z}/${x}/${y}`;
    let t = this.tiles.get(key);
    if (!t) {
      t = { img: new Image(), ok: false, bad: false };
      t.img.onload = () => { t.ok = true; this.dirty = true; };
      t.img.onerror = () => { t.bad = true; };
      t.img.src = L.url(z, x, y);
      this.tiles.set(key, t);
      if (this.tiles.size > 400) {                            // forget the oldest
        const first = this.tiles.keys().next().value; this.tiles.delete(first);
      }
    }
    return t;
  }
  drawTiles(ctx) {
    const L = LAYERS[this.layer];
    const zi = Math.max(0, Math.min(L.max, Math.floor(this.zoom + 1e-6)));
    const scale = Math.pow(2, this.zoom - zi);
    const c = toWorld(this.lat, this.lng, zi);
    const x0 = c[0] - this.w / 2 / scale, y0 = c[1] - this.h / 2 / scale;
    const tx0 = Math.floor(x0 / TILE), ty0 = Math.floor(y0 / TILE);
    const tx1 = Math.floor((x0 + this.w / scale) / TILE), ty1 = Math.floor((y0 + this.h / scale) / TILE);
    const n = Math.pow(2, zi), sz = TILE * scale;
    ctx.imageSmoothingEnabled = true;
    for (let ty = ty0; ty <= ty1; ty++) {
      if (ty < 0 || ty >= n) continue;
      for (let tx = tx0; tx <= tx1; tx++) {
        const wxp = ((tx % n) + n) % n;
        const sx = (tx * TILE - x0) * scale, sy = (ty * TILE - y0) * scale;
        const t = this.tile(zi, wxp, ty);
        if (t.ok) { ctx.drawImage(t.img, sx, sy, sz + 0.5, sz + 0.5); continue; }
        // not loaded yet: a part of a loaded parent tile, scaled up
        for (let up = 1; up <= 4 && zi - up >= 0; up++) {
          const pz = zi - up, f = Math.pow(2, up);
          const pk = `${this.layer}/${pz}/${Math.floor(wxp / f)}/${Math.floor(ty / f)}`;
          const p = this.tiles.get(pk);
          if (p && p.ok) {
            const part = TILE / f;
            ctx.drawImage(p.img, (wxp % f) * part, (ty % f) * part, part, part, sx, sy, sz + 0.5, sz + 0.5);
            break;
          }
        }
      }
    }
  }
}

// ── Circuit geometry (same method as the timer's lap_analysis.cpp) ──
const KMIN = 0.25, VALLEY = 0.5, CHORD_CIRC = 4.0;
const wrapDeg = (d) => { while (d > 180) d -= 360; while (d < -180) d += 360; return d; };

function crPoint(P0, P1, P2, P3, u) {          // centripetal Catmull-Rom
  const knot = (a, b, t) => t + Math.sqrt(Math.max(Math.hypot(b[0] - a[0], b[1] - a[1]), 1e-3));
  const t0 = 0, t1 = knot(P0, P1, t0), t2 = knot(P1, P2, t1), t3 = knot(P2, P3, t2);
  const t = t1 + (t2 - t1) * u, r = [0, 0];
  for (let c = 0; c < 2; c++) {
    const A1 = (t1 - t) / (t1 - t0) * P0[c] + (t - t0) / (t1 - t0) * P1[c];
    const A2 = (t2 - t) / (t2 - t1) * P1[c] + (t - t1) / (t2 - t1) * P2[c];
    const A3 = (t3 - t) / (t3 - t2) * P2[c] + (t - t2) / (t3 - t2) * P3[c];
    const B1 = (t2 - t) / (t2 - t0) * A1 + (t - t0) / (t2 - t0) * A2;
    const B2 = (t3 - t) / (t3 - t1) * A2 + (t - t1) / (t3 - t1) * A3;
    r[c] = (t2 - t) / (t2 - t1) * B1 + (t - t1) / (t2 - t1) * B2;
  }
  return r;
}

function resampleClosed(P, step) {             // P: [[x,y]...] closed
  const np = P.length;
  let len = 0;
  for (let i = 0; i < np; i++) { const j = (i + 1) % np; len += Math.hypot(P[j][0] - P[i][0], P[j][1] - P[i][1]); }
  const n = Math.floor(len / step);
  if (n < 8) return [];
  const out = [];
  let seg = 0, walked = 0, segLen = Math.hypot(P[1][0] - P[0][0], P[1][1] - P[0][1]);
  for (let k = 0; k < n; k++) {
    const want = k * step;
    while (walked + segLen < want && seg < np) {
      walked += segLen; seg++;
      const a = seg % np, b = (seg + 1) % np;
      segLen = Math.hypot(P[b][0] - P[a][0], P[b][1] - P[a][1]);
    }
    const a = seg % np, b = (seg + 1) % np;
    let u = segLen > 1e-6 ? (want - walked) / segLen : 0;
    u = Math.max(0, Math.min(1, u));
    out.push([P[a][0] + (P[b][0] - P[a][0]) * u, P[a][1] + (P[b][1] - P[a][1]) * u]);
  }
  return out;
}

function curvature(X, step, chord) {
  const n = X.length, w = Math.max(1, Math.round(chord / step));
  const h = new Float64Array(n), k = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const a = X[(i - w + n) % n], b = X[(i + w) % n];
    h[i] = Math.atan2(b[0] - a[0], b[1] - a[1]) * R2D;
  }
  for (let i = 0; i < n; i++) k[i] = wrapDeg(h[(i + w) % n] - h[(i - w + n) % n]) / (2 * w * step);
  return k;
}

// Centre line through the points (closed, start = point 0), 1-2 m spacing
function centreLine(pts) {
  if (pts.length < 3) return null;
  const L = makeLocal(pts[0].lat, pts[0].lng);
  const P = pts.map((p) => L.xy(p)), m = P.length, dense = [];
  for (let i = 0; i < m; i++) {
    const i0 = (i - 1 + m) % m, i2 = (i + 1) % m, i3 = (i + 2) % m;
    const sub = Math.max(2, Math.floor(Math.hypot(P[i2][0] - P[i][0], P[i2][1] - P[i][1]) / 0.5));
    for (let s = 0; s < sub; s++) dense.push(crPoint(P[i0], P[i], P[i2], P[i3], s / sub));
  }
  let len = 0;
  for (let i = 0; i < dense.length; i++) { const j = (i + 1) % dense.length; len += Math.hypot(dense[j][0] - dense[i][0], dense[j][1] - dense[i][1]); }
  const step = len > 6000 ? 2 : 1;
  const X = resampleClosed(dense, step);
  if (X.length < 16) return null;
  const k = curvature(X, step, CHORD_CIRC);
  return { X, k, step, len: X.length * step, L, ll: X.map((q) => L.ll(q[0], q[1])) };
}

// The timer's detectOnPath(): corners + straights on a closed line
function detectOnPath(k, n, step, minAngle, minStraight) {
  if (n < 16) return [];
  let r0 = 0;
  for (let i = 1; i < n; i++) if (Math.abs(k[i]) < Math.abs(k[r0])) r0 = i;
  const K = (j) => k[(r0 + j) % n];
  const pcs = [], win = Math.max(1, Math.round(5 / step));
  let j = 0;
  while (j < n) {
    const v = K(j);
    if (Math.abs(v) < KMIN) { j++; continue; }
    const sg = v > 0 ? 1 : -1, a = j;
    while (j + 1 < n && K(j + 1) * sg >= KMIN) j++;
    const b = j; j++;
    const peaks = [];
    for (let t = a; t <= b && peaks.length < 32; t++) {
      const m = Math.abs(K(t)); let top = true;
      for (let u = Math.max(a, t - win); u <= Math.min(b, t + win) && top; u++) if (Math.abs(K(u)) > m) top = false;
      if (top && (peaks.length === 0 || t - peaks[peaks.length - 1] > win)) peaks.push(t);
    }
    let start = a;
    for (let p = 0; p + 1 < peaks.length; p++) {
      let v0 = peaks[p];
      for (let t = peaks[p]; t <= peaks[p + 1]; t++) if (Math.abs(K(t)) < Math.abs(K(v0))) v0 = t;
      const lim = VALLEY * Math.min(Math.abs(K(peaks[p])), Math.abs(K(peaks[p + 1])));
      if (Math.abs(K(v0)) < lim && pcs.length < 120) { pcs.push({ a: start, b: v0, dir: sg }); start = v0 + 1; }
    }
    if (pcs.length < 120) pcs.push({ a: start, b, dir: sg });
  }
  const cor = [];
  for (const pc of pcs) {
    if (cor.length >= 30) break;
    let ang = 0, apex = pc.a;
    for (let t = pc.a; t <= pc.b; t++) { ang += K(t) * step; if (Math.abs(K(t)) > Math.abs(K(apex))) apex = t; }
    if (Math.abs(ang) >= minAngle) cor.push({ ...pc, apex });
  }
  const out = [];
  for (let c = 0; c < cor.length && out.length < 60; c++) {
    out.push({ idx: (r0 + cor[c].apex) % n, type: 'C', dir: cor[c].dir });
    const nb = c + 1 < cor.length ? cor[c + 1].a : cor[0].a + n;
    let gap = nb - cor[c].b;
    if (cor.length === 1) gap = n - (cor[0].b - cor[0].a);
    if (gap * step >= minStraight && out.length < 60) out.push({ idx: (r0 + cor[c].b + Math.trunc(gap / 2)) % n, type: 'S', dir: 0 });
  }
  if (cor.length === 0) out.push({ idx: (r0 + Math.trunc(n / 2)) % n, type: 'S', dir: 0 });
  out.sort((a, b) => a.idx - b.idx);
  return out;
}

function dirAt(cl, i) {                         // + right-hand, - left-hand
  const n = cl.X.length, w = Math.floor(15 / cl.step); let best = 0;
  for (let d = -w; d <= w; d++) { const v = cl.k[((i + d) % n + n) % n]; if (Math.abs(v) > Math.abs(best)) best = v; }
  return best >= 0 ? 1 : -1;
}
function nearestOnLine(cl, p) {
  const q = cl.L.xy(p); let best = 0, bd = Infinity;
  for (let i = 0; i < cl.X.length; i++) {
    const d = (cl.X[i][0] - q[0]) ** 2 + (cl.X[i][1] - q[1]) ** 2;
    if (d < bd) { bd = d; best = i; }
  }
  return { i: best, d: Math.sqrt(bd) };
}

// Start/finish LINE across the track at point 0 (A left, B right),
// half the road width + 5 m each side - as the timer's Establish Circuit
function startLine(c, cl) {
  if (!cl) return null;
  const ahead = cl.X[Math.min(cl.X.length - 1, Math.round(5 / cl.step))], p0 = cl.X[0];
  let ux = ahead[0] - p0[0], uy = ahead[1] - p0[1];
  const L = Math.hypot(ux, uy) || 1; ux /= L; uy /= L;
  const half = c.widthM / 2 + 5, lx = -uy * half, ly = ux * half;
  return { a: cl.L.ll(p0[0] + lx, p0[1] + ly), b: cl.L.ll(p0[0] - lx, p0[1] - ly), dir: [ux, uy] };
}

// Points spread evenly along the smooth line (start kept as point 0)
function tidyPoints(pts, spacing) {
  const cl = centreLine(pts);
  if (!cl) return pts;
  const step = Math.max(spacing, cl.len / (MAX_POINTS - 1));
  const every = Math.max(1, Math.round(step / cl.step)), out = [];
  for (let i = 0; i < cl.X.length && out.length < MAX_POINTS; i += every) out.push(cl.ll[i]);
  return out;
}

// Nearest segment of the (closed) point list to p: {i, t, d (m), q}
function nearestSegment(pts, p) {
  const L = makeLocal(p.lat, p.lng); let best = null;
  for (let i = 0; i < pts.length; i++) {
    const a = L.xy(pts[i]), b = L.xy(pts[(i + 1) % pts.length]);
    const bx = b[0] - a[0], by = b[1] - a[1], l2 = bx * bx + by * by;
    let t = l2 > 1e-9 ? (-a[0] * bx - a[1] * by) / l2 : 0;
    t = Math.max(0, Math.min(1, t));
    const qx = a[0] + bx * t, qy = a[1] + by * t, d = Math.hypot(qx, qy);
    if (!best || d < best.d) best = { i, t, d, q: L.ll(qx, qy) };
  }
  return best;
}

// ── Files (the timers' formats) ─────────────────────────────
function fileStem(name) {                       // same rule as the timer
  let s = '';
  for (const ch of name.trim()) {
    if (/[A-Za-z0-9-]/.test(ch)) s += ch;
    else if ((ch === ' ' || ch === '_') && s && !s.endsWith('_')) s += '_';
  }
  return s.replace(/_+$/, '') || 'Circuit';
}
const f7 = (v) => v.toFixed(7);

// marks in track order, snapped onto the centre line
function orderedMarks(c, cl) {
  if (!cl) return [];
  return c.marks.map((m) => ({ m, i: nearestOnLine(cl, m).i }))
                .sort((a, b) => a.i - b.i)
                .map(({ m, i }) => ({ t: m.t, ...cl.ll[i] }));
}

function toCSV(c) {
  const cl = centreLine(c.pts), out = [c.name];
  for (const p of c.pts) out.push(`${f7(p.lng)},${f7(p.lat)}`);
  if (c.sf === 'line') { const s = startLine(c, cl); if (s) out.push(`L,${f7(s.a.lng)},${f7(s.a.lat)},${f7(s.b.lng)},${f7(s.b.lat)}`); }
  out.push(`W,${c.widthM}`);
  for (const m of orderedMarks(c, cl)) out.push(`${m.t},${f7(m.lng)},${f7(m.lat)}`);
  return out.join('\r\n') + '\r\n';
}

function toKML(c) {
  const cl = centreLine(c.pts), esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');
  const blocks = [];
  if (c.sf === 'line') {
    const s = startLine(c, cl);
    if (s) blocks.push(`<ExtendedData><Data name="rlt_gate"><value>${f7(s.a.lng)},${f7(s.a.lat)} ${f7(s.b.lng)},${f7(s.b.lat)}</value></Data></ExtendedData>`);
  }
  blocks.push(`<ExtendedData><Data name="rlt_width"><value>${c.widthM}</value></Data></ExtendedData>`);
  const ms = orderedMarks(c, cl);
  if (ms.length) blocks.push('<ExtendedData><Data name="rlt_marks"><value>' +
    ms.map((m) => `${m.t},${f7(m.lng)},${f7(m.lat)}`).join(' ') + '</value></Data></ExtendedData>');
  const coords = c.pts.map((p) => `${f7(p.lng)},${f7(p.lat)},0`).join(' ');
  return `<?xml version="1.0" encoding="UTF-8"?>\n<kml xmlns="http://www.opengis.net/kml/2.2"><Document>\n` +
    blocks.join('\n') + `\n<name>${esc(c.name)}</name>\n<Placemark><name>${esc(c.name)}</name>` +
    `<LineString><coordinates>${coords}</coordinates></LineString></Placemark>\n</Document></kml>\n`;
}

function markFrom(tok) {
  const m = /^([CcSs]),\s*(-?[\d.]+),\s*(-?[\d.]+)/.exec(tok);
  return m ? { t: m[1].toUpperCase(), lng: +m[2], lat: +m[3] } : null;
}

function parseCircuitText(text, fileName) {
  const c = newCircuit();
  const base = (fileName || 'Circuit').replace(/\.[^.]*$/, '');
  if (/<kml|<coordinates/i.test(text)) {
    c.name = base.replace(/_/g, ' ');
    const blocks = [...text.matchAll(/<coordinates>([\s\S]*?)<\/coordinates>/gi)];
    for (const b of blocks)
      for (const tok of b[1].trim().split(/\s+/)) {
        const v = tok.split(',');
        if (v.length >= 2 && isFinite(+v[0]) && isFinite(+v[1])) c.pts.push({ lng: +v[0], lat: +v[1] });
      }
    const data = (n) => { const m = new RegExp(`<Data name="${n}">\\s*<value>([\\s\\S]*?)</value>`, 'i').exec(text); return m ? m[1].trim() : null; };
    const mk = data('rlt_marks');
    if (mk) for (const t of mk.split(/\s+/)) { const m = markFrom(t); if (m) c.marks.push(m); }
    c.sf = data('rlt_gate') ? 'line' : 'point';
    const w = data('rlt_width'); if (w && +w >= 3 && +w <= 30) c.widthM = Math.round(+w);
  } else {
    const lines = text.replace(/^﻿/, '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    c.name = lines.length ? lines[0] : base;
    c.sf = 'point';
    for (const l of lines.slice(1)) {
      const m = markFrom(l);
      if (m) { c.marks.push(m); continue; }
      if (/^[Ll],/.test(l)) { c.sf = 'line'; continue; }
      if (/^[Ww],/.test(l)) { const w = +l.slice(2); if (w >= 3 && w <= 30) c.widthM = Math.round(w); continue; }
      const v = l.split(',');
      if (v.length >= 2 && isFinite(+v[0]) && isFinite(+v[1])) c.pts.push({ lng: +v[0], lat: +v[1] });
    }
  }
  // a closed outline repeats the first point at the end
  if (c.pts.length > 2 && distM(c.pts[0], c.pts[c.pts.length - 1]) < 0.05) c.pts.pop();
  c.pts = c.pts.filter((p) => Math.abs(p.lat) <= 90 && Math.abs(p.lng) <= 180);
  if (c.pts.length > MAX_POINTS) c.pts = tidyPoints(c.pts, 10);
  return c;
}

// ── App state ───────────────────────────────────────────────
const ANGLES = [10, 15, 20, 25, 30, 45, 60], STRAIGHTS = [20, 30, 40, 60, 80, 100, 150];
function newCircuit() { return { name: 'New circuit', pts: [], sf: 'line', widthM: 10, marks: [] }; }
const S = {
  c: newCircuit(), cl: null, auto: [], tab: 'track', selPt: -1, selMark: -1, addMode: null,
  undo: [], fmt: 'csv', libId: null, osm: null, angle: 20, straight: 40, me: null, dragging: false,
};
const $ = (id) => document.getElementById(id);
const store = {
  get(k, d) { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch (e) { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* full or blocked */ } },
};
const map = new MapView($('map'));

function toast(msg, err, ms = 3200) {
  const t = $('toast'); t.textContent = msg; t.className = err ? 'err' : ''; t.hidden = false;
  clearTimeout(toast.tm); toast.tm = setTimeout(() => (t.hidden = true), ms);
}

function snapshot() { return JSON.stringify(S.c); }
function pushUndo() { S.undo.push(snapshot()); if (S.undo.length > 60) S.undo.shift(); $('btnUndo').disabled = false; }
function change(fn) { pushUndo(); fn(); recompute(); }

function recompute() {
  const c = S.c;
  S.cl = S.dragging ? S.cl : centreLine(c.pts);
  S.auto = [];
  if (S.cl && !c.marks.length)
    S.auto = detectOnPath(S.cl.k, S.cl.X.length, S.cl.step, S.angle, S.straight)
      .map((f) => ({ t: f.type, ...S.cl.ll[f.idx] }));
  if (S.selPt >= c.pts.length) S.selPt = -1;
  if (S.selMark >= c.marks.length) S.selMark = -1;
  updateTexts();
  store.set('rlt.cb.cur', { c, libId: S.libId });
  map.redraw();
}

function cornerCounts(list) {
  let nc = 0; for (const m of list) if (m.t === 'C') nc++;
  return [nc, list.length - nc];
}
function updateTexts() {
  const c = S.c;
  $('nameText').textContent = c.name;
  const len = S.cl ? Math.round(S.cl.len) : 0;
  const [nc, ns] = cornerCounts(c.marks.length ? c.marks : S.auto);
  $('infoText').textContent = c.pts.length < 3 ? `${c.pts.length} point${c.pts.length === 1 ? '' : 's'} - add at least 3`
    : `${c.pts.length} points · ${len} m · ${nc} corners${c.marks.length ? '' : ' (auto)'}`;
  $('widthVal').textContent = `${c.widthM} m`;
  $('angleVal').textContent = `${S.angle}°`;
  $('straightVal').textContent = `${S.straight} m`;
  $('btnDelPt').disabled = S.selPt < 0;
  $('btnDelMark').disabled = S.selMark < 0;
  $('btnAddC').classList.toggle('on', S.addMode === 'C');
  $('btnAddS').classList.toggle('on', S.addMode === 'S');
  for (const b of document.querySelectorAll('#sfType button')) b.classList.toggle('on', b.dataset.sf === c.sf);
  for (const b of document.querySelectorAll('#fmt button')) b.classList.toggle('on', b.dataset.fmt === S.fmt);
  $('cornerHint').textContent = c.marks.length
    ? 'Orange = right-hand corner, blue = left, green = straight. Drag a mark along the track; tap it to select.'
    : 'Dashed marks are found automatically (the timer would find the same). Tap Auto to keep and edit them.';
  const file = `${fileStem(c.name)}.${S.fmt === 'kml' ? 'kml' : 'CSV'}`;
  $('saveHint').innerHTML = c.pts.length < 3 ? 'Add at least 3 points first.' :
    `<b>${file}</b> · ${c.pts.length} points · ${len} m · start/finish ${c.sf === 'line' ? 'line' : 'point'} · ` +
    (c.marks.length ? `${nc} corner${nc === 1 ? '' : 's'} + ${ns} straight${ns === 1 ? '' : 's'} saved in the file` : 'corners found by the timer') +
    '<br>Copy, then on the timer’s Wi-Fi page paste it into "Paste circuit". Or share the file and upload it there.';
  $('attrib').textContent = LAYERS[map.layer].attrib + ' · Search, tracks © OpenStreetMap contributors';
  $('btnLayer').classList.toggle('on', map.layer === 'map');
  const sh = $('sheet').offsetHeight;
  document.documentElement.style.setProperty('--sheet-h', sh + 'px');
}

// ── Drawing ─────────────────────────────────────────────────
function pathScreen(ctx, list, close) {
  ctx.beginPath();
  list.forEach((p, i) => { const s = map.toScreen(p.lat, p.lng); i ? ctx.lineTo(s[0], s[1]) : ctx.moveTo(s[0], s[1]); });
  if (close) ctx.closePath();
}
function markShape(ctx, x, y, m, label, selected, dashed) {
  const corner = m.t === 'C';
  const col = corner ? (S.cl && dirAt(S.cl, nearestOnLine(S.cl, m).i) > 0 ? '#ffb000' : '#3ea6ff') : '#2ecc71';
  const r = selected ? 17 : 13;
  ctx.beginPath();
  if (corner) ctx.arc(x, y, r, 0, Math.PI * 2);
  else ctx.roundRect ? ctx.roundRect(x - r, y - r, 2 * r, 2 * r, 5) : ctx.rect(x - r, y - r, 2 * r, 2 * r);
  ctx.setLineDash(dashed ? [4, 3] : []);
  ctx.fillStyle = dashed ? 'rgba(0,0,0,.55)' : col; ctx.fill();
  ctx.lineWidth = selected ? 4 : 2; ctx.strokeStyle = selected ? '#fff' : (dashed ? col : '#000'); ctx.stroke();
  ctx.setLineDash([]);
  ctx.fillStyle = dashed ? col : '#000'; ctx.font = 'bold 13px sans-serif'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  ctx.fillText(label, x, y + 0.5);
}

map.onDraw = (ctx) => {
  const c = S.c, mpp = map.metresPerPx();
  // tracks found in OpenStreetMap
  if (S.osm) S.osm.ways.forEach((w, i) => {
    pathScreen(ctx, w.pts, false);
    ctx.lineWidth = i === S.osm.sel ? 7 : 4; ctx.strokeStyle = i === S.osm.sel ? '#ffb000' : '#22d3ee';
    ctx.lineJoin = ctx.lineCap = 'round'; ctx.stroke();
  });
  const line = S.dragging || !S.cl ? c.pts : S.cl.ll;
  if (c.pts.length >= 2) {
    pathScreen(ctx, line, c.pts.length >= 3);
    ctx.lineJoin = ctx.lineCap = 'round';
    ctx.lineWidth = Math.max(3, c.widthM / mpp); ctx.strokeStyle = 'rgba(255,255,255,0.22)'; ctx.stroke();
    ctx.lineWidth = 2; ctx.strokeStyle = '#ffb000'; ctx.stroke();
  }
  // riding direction: small arrows every ~60 m
  if (S.cl && !S.dragging) {
    const every = Math.max(1, Math.round(Math.max(60, 40 * mpp) / S.cl.step));
    ctx.fillStyle = '#ffb000';
    for (let i = every; i < S.cl.X.length - 5; i += every) {
      const a = map.toScreen(S.cl.ll[i].lat, S.cl.ll[i].lng), b = map.toScreen(S.cl.ll[i + 2].lat, S.cl.ll[i + 2].lng);
      const ang = Math.atan2(b[1] - a[1], b[0] - a[0]);
      ctx.save(); ctx.translate(a[0], a[1]); ctx.rotate(ang);
      ctx.beginPath(); ctx.moveTo(6, 0); ctx.lineTo(-4, -5); ctx.lineTo(-4, 5); ctx.closePath(); ctx.fill(); ctx.restore();
    }
  }
  // start / finish
  if (c.pts.length >= 3 && S.cl && !S.dragging) {
    const s = startLine(c, S.cl), p0 = map.toScreen(c.pts[0].lat, c.pts[0].lng);
    if (c.sf === 'line' && s) {
      const a = map.toScreen(s.a.lat, s.a.lng), b = map.toScreen(s.b.lat, s.b.lng);
      ctx.beginPath(); ctx.moveTo(a[0], a[1]); ctx.lineTo(b[0], b[1]);
      ctx.lineWidth = 6; ctx.strokeStyle = '#000'; ctx.stroke();
      ctx.lineWidth = 3; ctx.strokeStyle = '#fff'; ctx.stroke();
    } else {
      ctx.beginPath(); ctx.arc(p0[0], p0[1], Math.max(6, 16 / mpp), 0, Math.PI * 2);
      ctx.setLineDash([6, 5]); ctx.lineWidth = 2; ctx.strokeStyle = '#fff'; ctx.stroke(); ctx.setLineDash([]);
    }
    if (s) {                                           // direction arrow at the start
      const L = Math.max(28, 14 / mpp), ex = p0[0] + s.dir[0] * L, ey = p0[1] - s.dir[1] * L;
      ctx.beginPath(); ctx.moveTo(p0[0], p0[1]); ctx.lineTo(ex, ey);
      ctx.lineWidth = 4; ctx.strokeStyle = '#2ecc71'; ctx.stroke();
      const ang = Math.atan2(ey - p0[1], ex - p0[0]);
      ctx.save(); ctx.translate(ex, ey); ctx.rotate(ang); ctx.fillStyle = '#2ecc71';
      ctx.beginPath(); ctx.moveTo(10, 0); ctx.lineTo(-6, -8); ctx.lineTo(-6, 8); ctx.closePath(); ctx.fill(); ctx.restore();
    }
  }
  // points
  if (S.tab === 'track' || c.pts.length < 3) c.pts.forEach((p, i) => {
    const s = map.toScreen(p.lat, p.lng), sel = i === S.selPt;
    ctx.beginPath(); ctx.arc(s[0], s[1], sel ? 10 : (i === 0 ? 8 : 6), 0, Math.PI * 2);
    ctx.fillStyle = sel ? '#ffb000' : (i === 0 ? '#2ecc71' : '#fff'); ctx.fill();
    ctx.lineWidth = 2; ctx.strokeStyle = '#000'; ctx.stroke();
  });
  // corners / straights
  if (S.cl && !S.dragging) {
    const list = c.marks.length ? c.marks : S.auto, dashed = !c.marks.length;
    const pos = list.map((m, i) => ({ m, i, k: nearestOnLine(S.cl, m).i })).sort((a, b) => a.k - b.k);
    let nc = 0, ns = 0;
    const lab = new Map();
    for (const p of pos) lab.set(p.i, p.m.t === 'C' ? String(++nc) : 'S' + (++ns));
    list.forEach((m, i) => {
      const q = S.cl.ll[nearestOnLine(S.cl, m).i], s = map.toScreen(q.lat, q.lng);
      markShape(ctx, s[0], s[1], m, lab.get(i), !dashed && i === S.selMark, dashed);
    });
  }
  if (S.me) {
    const s = map.toScreen(S.me.lat, S.me.lng);
    ctx.beginPath(); ctx.arc(s[0], s[1], 8, 0, Math.PI * 2); ctx.fillStyle = '#3ea6ff'; ctx.fill();
    ctx.lineWidth = 3; ctx.strokeStyle = '#fff'; ctx.stroke();
  }
};

// ── Touch on the map ────────────────────────────────────────
function screenDist(p, x, y) { const s = map.toScreen(p.lat, p.lng); return Math.hypot(s[0] - x, s[1] - y); }
function hitPoint(x, y) {
  let best = -1, bd = 24;
  S.c.pts.forEach((p, i) => { const d = screenDist(p, x, y); if (d < bd) { bd = d; best = i; } });
  return best;
}
function hitMark(x, y) {
  if (!S.cl) return -1;
  let best = -1, bd = 26;
  S.c.marks.forEach((m, i) => { const d = screenDist(S.cl.ll[nearestOnLine(S.cl, m).i], x, y); if (d < bd) { bd = d; best = i; } });
  return best;
}
function lineIndexNear(ll, maxPx) {
  if (!S.cl) return -1;
  const n = nearestOnLine(S.cl, ll);
  return n.d / map.metresPerPx() <= maxPx ? n.i : -1;
}
function makeMarksExplicit() { if (!S.c.marks.length && S.auto.length) S.c.marks = S.auto.map((m) => ({ ...m })); }

map.hitTest = (x, y) => {
  if (S.osm) return null;
  if (S.tab === 'track') { const i = hitPoint(x, y); return i >= 0 ? { kind: 'pt', i } : null; }
  if (S.tab === 'corners') {
    if (!S.c.marks.length && S.auto.length) {               // dragging a dashed mark: keep them all
      let best = -1, bd = 26;
      S.auto.forEach((m, i) => { const d = screenDist(S.cl.ll[nearestOnLine(S.cl, m).i], x, y); if (d < bd) { bd = d; best = i; } });
      return best >= 0 ? { kind: 'mark', i: best, auto: true } : null;
    }
    const i = hitMark(x, y); return i >= 0 ? { kind: 'mark', i } : null;
  }
  return null;
};
map.onDragStart = (it) => {
  pushUndo();
  if (it.kind === 'pt') { S.selPt = it.i; S.dragging = true; }
  if (it.kind === 'mark') { if (it.auto) makeMarksExplicit(); S.selMark = it.i; }
};
map.onDrag = (it, ll) => {
  if (it.kind === 'pt') { S.c.pts[it.i] = ll; }
  if (it.kind === 'mark' && S.cl) {
    const n = nearestOnLine(S.cl, ll);
    if (n.d / map.metresPerPx() < 80) { const q = S.cl.ll[n.i]; S.c.marks[it.i] = { t: S.c.marks[it.i].t, lat: q.lat, lng: q.lng }; }
  }
};
map.onDragEnd = () => { S.dragging = false; recompute(); };

map.onTap = (ll, x, y, item) => {
  const c = S.c;
  if (S.osm) {                                     // pick a track found in OpenStreetMap
    let best = -1, bd = 30;
    S.osm.ways.forEach((w, i) => w.pts.forEach((p) => { const d = screenDist(p, x, y); if (d < bd) { bd = d; best = i; } }));
    S.osm.sel = best; osmText(); map.redraw(); return;
  }
  if (S.tab === 'track') {
    if (item && item.kind === 'pt') { S.selPt = S.selPt === item.i ? -1 : item.i; updateTexts(); map.redraw(); return; }
    if (S.selPt >= 0) { S.selPt = -1; updateTexts(); map.redraw(); return; }
    if (c.pts.length >= MAX_POINTS) { toast(`${MAX_POINTS} points is the most - use Tidy line`, true); return; }
    change(() => {
      if (c.pts.length >= 3) {
        const seg = nearestSegment(c.pts, ll);
        if (seg && seg.d / map.metresPerPx() < 24) { c.pts.splice(seg.i + 1, 0, ll); return; }
      }
      c.pts.push(ll);
    });
    return;
  }
  if (S.tab === 'start') {
    if (c.pts.length < 3) { toast('Draw the track first (Track tab)', true); return; }
    const seg = nearestSegment(c.pts, ll);
    if (!seg || seg.d / map.metresPerPx() > 40) { toast('Tap on the track line', true); return; }
    change(() => {
      let k;
      const a = c.pts[seg.i], b = c.pts[(seg.i + 1) % c.pts.length];
      if (distM(seg.q, a) < 1.5) k = seg.i;
      else if (distM(seg.q, b) < 1.5) k = (seg.i + 1) % c.pts.length;
      else { c.pts.splice(seg.i + 1, 0, seg.q); k = seg.i + 1; }
      c.pts = c.pts.slice(k).concat(c.pts.slice(0, k));      // the start becomes point 0
    });
    toast('Start/finish set. Check the green arrow shows the riding direction.');
    return;
  }
  if (S.tab === 'corners') {
    if (S.addMode) {
      const i = lineIndexNear(ll, 40);
      if (i < 0) { toast('Tap on the track line', true); return; }
      change(() => { makeMarksExplicit(); c.marks.push({ t: S.addMode, ...S.cl.ll[i] }); S.selMark = c.marks.length - 1; S.addMode = null; });
      return;
    }
    S.selMark = item && item.kind === 'mark' && !item.auto ? (S.selMark === item.i ? -1 : item.i) : -1;
    updateTexts(); map.redraw();
  }
};

// ── Buttons ─────────────────────────────────────────────────
function setTab(t) {
  S.tab = t; S.selPt = -1; S.selMark = -1; S.addMode = null;
  for (const b of document.querySelectorAll('#tabs button')) b.classList.toggle('on', b.dataset.tab === t);
  for (const p of document.querySelectorAll('.pane')) p.hidden = p.id !== 'pane-' + t;
  updateTexts(); map.redraw();
}
for (const b of document.querySelectorAll('#tabs button')) b.onclick = () => setTab(b.dataset.tab);

$('btnUndo').onclick = () => {
  if (!S.undo.length) return;
  S.c = JSON.parse(S.undo.pop()); S.selPt = S.selMark = -1;
  $('btnUndo').disabled = !S.undo.length; recompute();
};
$('btnTidy').onclick = () => {
  if (S.c.pts.length < 3) { toast('Add at least 3 points first', true); return; }
  change(() => { S.c.pts = tidyPoints(S.c.pts, 10); S.selPt = -1; });
  toast(`Smoothed: ${S.c.pts.length} points, every ${Math.round(S.cl.len / S.c.pts.length)} m`);
};
$('btnDelPt').onclick = () => { if (S.selPt >= 0) change(() => { S.c.pts.splice(S.selPt, 1); S.selPt = -1; }); };
$('btnClearPts').onclick = () => {
  if (S.c.pts.length && !confirm('Remove all points and corners?')) return;
  change(() => { S.c.pts = []; S.c.marks = []; });
};
$('btnReverse').onclick = () => {
  if (S.c.pts.length < 3) return;
  change(() => { const [p0, ...rest] = S.c.pts; S.c.pts = [p0, ...rest.reverse()]; });
  toast('Direction reversed');
};
for (const b of document.querySelectorAll('#sfType button')) b.onclick = () => change(() => { S.c.sf = b.dataset.sf; });
for (const b of document.querySelectorAll('#fmt button')) b.onclick = () => { S.fmt = b.dataset.fmt; updateTexts(); };
for (const b of document.querySelectorAll('.step')) b.onclick = () => {
  const d = +b.dataset.d;
  if (b.dataset.step === 'width') change(() => { S.c.widthM = Math.max(3, Math.min(30, S.c.widthM + d)); });
  else {
    const arr = b.dataset.step === 'angle' ? ANGLES : STRAIGHTS, key = b.dataset.step === 'angle' ? 'angle' : 'straight';
    const i = Math.max(0, Math.min(arr.length - 1, arr.indexOf(S[key]) + d));
    S[key] = arr[i]; store.set('rlt.cb.opts', { angle: S.angle, straight: S.straight });
    recompute();
    if (S.c.marks.length) toast('Tap Auto to find the corners again with this setting');
  }
};
$('btnAuto').onclick = () => {
  if (!S.cl) { toast('Draw the track first', true); return; }
  change(() => {
    S.c.marks = detectOnPath(S.cl.k, S.cl.X.length, S.cl.step, S.angle, S.straight).map((f) => ({ t: f.type, ...S.cl.ll[f.idx] }));
    S.selMark = -1;
  });
  const [nc, ns] = cornerCounts(S.c.marks);
  toast(`${nc} corner${nc === 1 ? '' : 's'}, ${ns} straight${ns === 1 ? '' : 's'} - drag to adjust`);
};
$('btnAddC').onclick = () => { S.addMode = S.addMode === 'C' ? null : 'C'; updateTexts(); if (S.addMode) toast('Tap the track where the corner is'); };
$('btnAddS').onclick = () => { S.addMode = S.addMode === 'S' ? null : 'S'; updateTexts(); if (S.addMode) toast('Tap the track where the straight is'); };
$('btnDelMark').onclick = () => { if (S.selMark >= 0) change(() => { S.c.marks.splice(S.selMark, 1); S.selMark = -1; }); };

$('btnZoomIn').onclick = () => map.zoomAround(map.w / 2, map.h / 2, Math.round(map.zoom) + 1);
$('btnZoomOut').onclick = () => map.zoomAround(map.w / 2, map.h / 2, Math.round(map.zoom) - 1);
$('btnLayer').onclick = () => { map.layer = map.layer === 'sat' ? 'map' : 'sat'; store.set('rlt.cb.layer', map.layer); updateTexts(); map.redraw(); };
$('btnLocate').onclick = () => {
  if (!navigator.geolocation) { toast('No location on this device', true); return; }
  navigator.geolocation.getCurrentPosition((p) => {
    S.me = { lat: p.coords.latitude, lng: p.coords.longitude };
    map.setView(S.me.lat, S.me.lng, Math.max(map.zoom, 16));
  }, () => toast('Location not available (allow it for this site)', true), { enableHighAccuracy: true, timeout: 15000 });
};

// ── Name ──
$('btnName').onclick = () => { $('inName').value = S.c.name; $('dlgName').showModal(); };
$('dlgName').addEventListener('close', () => {
  if ($('dlgName').returnValue !== 'ok') return;
  const v = $('inName').value.replace(/[^A-Za-z0-9 \-_.()]/g, '').trim().slice(0, 40);
  if (v) change(() => { S.c.name = v; });
});

// ── Save / share ──
function fileFor(c) {
  const kml = S.fmt === 'kml';
  return { name: `${fileStem(c.name)}.${kml ? 'kml' : 'CSV'}`, text: kml ? toKML(c) : toCSV(c),
           type: kml ? 'application/vnd.google-earth.kml+xml' : 'text/csv' };
}
function ready() {
  if (S.c.pts.length < 3) { toast('Add at least 3 points first', true); return false; }
  if (S.c.name === 'New circuit') { toast('Give the circuit a name first (tap the name at the top)', true); return false; }
  return true;
}
$('btnCopy').onclick = async () => {
  if (!ready()) return;
  const text = toCSV(S.c);
  try { await navigator.clipboard.writeText(text); toast('Copied. On the timer’s Wi-Fi page, paste it into "Paste circuit".', false, 5000); }
  catch (e) { prompt('Copy this text:', text); }
};
function download(name, text, type) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type }));
  a.download = name; document.body.appendChild(a); a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 2000);
}
$('btnShare').onclick = async () => {
  if (!ready()) return;
  const f = fileFor(S.c);
  try {
    const file = new File([f.text], f.name, { type: f.type });
    if (navigator.canShare && navigator.canShare({ files: [file] })) { await navigator.share({ files: [file], title: f.name }); return; }
  } catch (e) { if (e && e.name === 'AbortError') return; }
  download(f.name, f.text, f.type);
};

// ── Library (kept in this browser) ──
function lib() { return store.get('rlt.cb.lib', []); }
function keep(silent) {
  const L = lib(), now = Date.now();
  let e = S.libId && L.find((x) => x.id === S.libId);
  if (!e) { e = { id: 'c' + now.toString(36) }; L.unshift(e); S.libId = e.id; }
  e.name = S.c.name; e.t = now; e.c = S.c;
  store.set('rlt.cb.lib', L); store.set('rlt.cb.cur', { c: S.c, libId: S.libId });
  if (!silent) toast('Kept on this phone');
}
$('btnKeep').onclick = () => { if (S.c.pts.length) keep(); };
function openCircuit(c, libId) {
  S.c = c; S.libId = libId || null; S.undo = []; $('btnUndo').disabled = true;
  S.selPt = S.selMark = -1; recompute();
  if (c.pts.length) map.fitBounds(c.pts);
}
function renderLib() {
  const ul = $('libList'); ul.innerHTML = '';
  const L = lib();
  if (!L.length) { ul.innerHTML = '<li class="hint">No circuits kept yet.</li>'; return; }
  for (const e of L) {
    const li = document.createElement('li');
    li.innerHTML = `<div class="t"><b></b><small>${e.c.pts.length} points · ${new Date(e.t).toLocaleDateString()}</small></div>` +
                   '<button data-a="open">Open</button><button data-a="del" class="danger">&#128465;</button>';
    li.querySelector('b').textContent = e.name;
    li.querySelector('[data-a=open]').onclick = (ev) => { ev.preventDefault(); $('dlgLib').close(); openCircuit(e.c, e.id); setTab('track'); };
    li.querySelector('[data-a=del]').onclick = (ev) => {
      ev.preventDefault();
      if (!confirm(`Delete "${e.name}" from this phone?`)) return;
      store.set('rlt.cb.lib', lib().filter((x) => x.id !== e.id));
      if (S.libId === e.id) S.libId = null;
      renderLib();
    };
    ul.appendChild(li);
  }
}
$('btnMenu').onclick = () => { renderLib(); $('dlgLib').showModal(); };
$('btnNew').onclick = (e) => {
  e.preventDefault();
  if (S.c.pts.length) keep(true);
  $('dlgLib').close(); openCircuit(newCircuit(), null); setTab('track');
  toast('Find the track (search or 🏁), then tap the map to add points');
};
$('btnImport').onclick = (e) => { e.preventDefault(); $('fileIn').click(); };
$('fileIn').onchange = async () => {
  const f = $('fileIn').files[0]; $('fileIn').value = '';
  if (!f) return;
  const text = await f.text();
  if (/\.json$/i.test(f.name)) {                         // backup
    try {
      const b = JSON.parse(text);
      if (!b || !Array.isArray(b.circuits)) throw 0;
      const L = lib(), ids = new Set(L.map((x) => x.id));
      for (const e of b.circuits) if (!ids.has(e.id)) L.push(e);
      store.set('rlt.cb.lib', L); renderLib(); toast(`${b.circuits.length} circuits restored`);
    } catch (err) { toast('That is not a Circuit Builder backup', true); }
    return;
  }
  const c = parseCircuitText(text, f.name);
  if (c.pts.length < 3) { toast('No circuit points found in that file', true); return; }
  $('dlgLib').close(); openCircuit(c, null); setTab('track');
  toast(`Opened ${f.name}: ${c.pts.length} points`);
};
$('btnBackup').onclick = (e) => {
  e.preventDefault();
  download(`circuits-backup-${new Date().toISOString().slice(0, 10)}.json`,
           JSON.stringify({ app: 'rlt-circuit-builder', v: 1, circuits: lib() }), 'application/json');
};

// ── Place search (OpenStreetMap Nominatim) ──
$('btnSearch').onclick = () => { $('dlgSearch').showModal(); $('inSearch').focus(); };
$('searchForm').addEventListener('submit', async (e) => {
  if (e.submitter && e.submitter.value === 'cancel') return;
  e.preventDefault();
  const q = $('inSearch').value.trim(); if (!q) return;
  const ul = $('searchResults'); ul.innerHTML = '<li class="hint">Searching…</li>';
  try {
    const r = await fetch(`https://nominatim.openstreetmap.org/search?format=jsonv2&limit=8&q=${encodeURIComponent(q)}`,
                          { headers: { 'Accept-Language': 'en' } });
    const res = await r.json();
    ul.innerHTML = res.length ? '' : '<li class="hint">Nothing found. Try a town name.</li>';
    for (const p of res) {
      const li = document.createElement('li'); li.innerHTML = '<div class="t"><b></b><small></small></div>';
      li.querySelector('b').textContent = p.name || p.display_name.split(',')[0];
      li.querySelector('small').textContent = p.display_name;
      li.onclick = () => {
        $('dlgSearch').close();
        const bb = p.boundingbox ? p.boundingbox.map(Number) : null;
        if (bb) map.fitBounds([{ lat: bb[0], lng: bb[2] }, { lat: bb[1], lng: bb[3] }], 20);
        else map.setView(+p.lat, +p.lon, 16);
        if (map.zoom > 17) map.setView(map.lat, map.lng, 17);
      };
      ul.appendChild(li);
    }
  } catch (err) { ul.innerHTML = '<li class="hint">Search failed - check the internet connection.</li>'; }
});

// ── Track finder (OpenStreetMap raceways) ──
function osmText() {
  const o = S.osm; if (!o) return;
  const w = o.sel >= 0 ? o.ways[o.sel] : null;
  $('osmText').textContent = o.busy ? 'Looking for race / kart tracks here…'
    : !o.ways.length ? 'No tracks mapped here in OpenStreetMap. Draw it yourself on the satellite picture (Track tab).'
    : w ? `${w.name || 'Unnamed track'} · ${Math.round(w.len)} m${w.closed ? '' : ' (with the parts joined to it)'}`
    : `${o.ways.length} track line${o.ways.length > 1 ? 's' : ''} found (blue). Tap the one to use.`;
  $('btnUseOsm').disabled = !w;
}
$('btnFind').onclick = async () => {
  if (map.zoom < 13) { toast('Zoom in to the track first (or search for its place)', true); return; }
  const a = map.toLatLng(0, 0), b = map.toLatLng(map.w, map.h);
  const bb = `${b.lat},${a.lng},${a.lat},${b.lng}`;
  S.osm = { ways: [], sel: -1, busy: true }; $('osmBar').hidden = false; osmText();
  const q = `[out:json][timeout:25];(way["highway"="raceway"](${bb});way["leisure"="track"]["sport"~"motor|kart|motocross|motorcycle"](${bb});way["sport"="karting"](${bb}););out geom;`;
  try {
    const r = await fetch('https://overpass-api.de/api/interpreter', { method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'data=' + encodeURIComponent(q) });
    const j = await r.json();
    if (!S.osm) return;
    S.osm.ways = (j.elements || []).filter((e) => e.type === 'way' && e.geometry && e.geometry.length > 1).map((e) => {
      const pts = e.geometry.map((g) => ({ lat: g.lat, lng: g.lon }));
      let len = 0; for (let i = 1; i < pts.length; i++) len += distM(pts[i - 1], pts[i]);
      return { pts, len, name: e.tags && e.tags.name, closed: distM(pts[0], pts[pts.length - 1]) < 1, tags: e.tags || {} };
    });
  } catch (err) { if (S.osm) S.osm.ways = []; toast('Track search failed - check the internet connection', true); }
  if (S.osm) { S.osm.busy = false; osmText(); map.redraw(); }
};
$('btnOsmCancel').onclick = () => { S.osm = null; $('osmBar').hidden = true; map.redraw(); };

// Join the chosen line with the lines that continue it, until it closes
function chainWays(ways, start) {
  const used = new Set([start]);
  let pts = ways[start].pts.slice();
  const near = (a, b) => distM(a, b) < 2;
  for (let guard = 0; guard < 50 && !near(pts[0], pts[pts.length - 1]); guard++) {
    const end = pts[pts.length - 1];
    let pick = -1, rev = false;
    ways.forEach((w, i) => {
      if (used.has(i) || pick >= 0) return;
      if (near(w.pts[0], end)) { pick = i; rev = false; }
      else if (near(w.pts[w.pts.length - 1], end)) { pick = i; rev = true; }
    });
    if (pick < 0) break;
    used.add(pick);
    const add = rev ? ways[pick].pts.slice().reverse() : ways[pick].pts;
    pts = pts.concat(add.slice(1));
  }
  if (pts.length > 2 && near(pts[0], pts[pts.length - 1])) pts.pop();
  return { pts, closed: true };
}
$('btnUseOsm').onclick = () => {
  const o = S.osm; if (!o || o.sel < 0) return;
  const w = o.ways[o.sel], ch = chainWays(o.ways, o.sel);
  change(() => {
    S.c.pts = tidyPoints(ch.pts, 10);
    if (S.c.name === 'New circuit' && w.name) S.c.name = w.name.replace(/[^A-Za-z0-9 \-_.()]/g, '').trim().slice(0, 40) || S.c.name;
    S.c.marks = [];
  });
  S.osm = null; $('osmBar').hidden = true;
  setTab('start');
  map.fitBounds(S.c.pts);
  toast('Track line copied. Now tap where the start/finish is, and check the direction arrow.', false, 6000);
};

// ── Start-up ──
(function init() {
  const o = store.get('rlt.cb.opts', null);
  if (o) { if (ANGLES.includes(o.angle)) S.angle = o.angle; if (STRAIGHTS.includes(o.straight)) S.straight = o.straight; }
  map.layer = store.get('rlt.cb.layer', 'sat') === 'map' ? 'map' : 'sat';
  const v = store.get('rlt.cb.view', null);
  if (v) map.setView(v.lat, v.lng, v.zoom); else map.setView(23.7, 121.0, 7);
  const cur = store.get('rlt.cb.cur', null);
  if (cur && cur.c && Array.isArray(cur.c.pts)) { S.c = Object.assign(newCircuit(), cur.c); S.libId = cur.libId || null; }
  setTab('track');
  recompute();
  setInterval(() => store.set('rlt.cb.view', { lat: map.lat, lng: map.lng, zoom: map.zoom }), 3000);
  if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').catch(() => {});
  window.CB = { S, map, toCSV, toKML, parseCircuitText, centreLine, detectOnPath, openCircuit, setTab, change, chainWays, tidyPoints };   // for testing
})();
