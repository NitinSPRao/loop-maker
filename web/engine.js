/* Loop engine. Same method as loopmaker/router.py: start -> A -> B -> start, where two shortest-path
   searches per A give the full loop size for every possible B. Runs in a Web Worker and in Node (tests). */
"use strict";
const LON0 = -122.2, LAT0 = 37.4, MX = 111320 * Math.cos(LAT0 * Math.PI / 180), MY = 110990;
const FEEL = {
  bike: { cycleway: .85, path: 1.2, track: 1.3, footway: 1.5, sidewalk: 3, crosswalk: 1.5, pedestrian: 2, bridleway: 9, steps: 30,
    living_street: 1.2, residential: 1.2, unclassified: .95, tertiary: .95, secondary: 1.1, primary: 1.5, trunk: 2.2, service: 1.7 },
  run: { cycleway: .8, path: .75, track: .75, footway: .85, sidewalk: 1.1, crosswalk: 1, pedestrian: .9, bridleway: .8, steps: 1.5,
    living_street: .95, residential: 1, unclassified: 1.05, tertiary: 1.2, secondary: 1.45, primary: 1.9, trunk: 4, service: 1.2 } };
const CLIMB = { bike: { flat: 5, hilly: 18 }, run: { flat: 6, hilly: 30 } };
const clamp = (x, a, b) => x < a ? a : x > b ? b : x;

function rngFrom(seed) {               // mulberry32
  let a = (seed * 7919 + 12345) >>> 0;
  return () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

function readGraph(buf) {
  const n = new Uint32Array(buf, 0, 1)[0], head = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 4, n)));
  const T = { int32: Int32Array, int16: Int16Array, uint16: Uint16Array, uint8: Uint8Array, float32: Float32Array }, a = {};
  for (const [k, [t, c, o]] of Object.entries(head.arrays)) a[k] = new T[t](buf, 4 + n + o, c);
  const m = a.u.length, cum = src => { const r = new Int32Array(m + 1); for (let i = 0; i < m; i++) r[i + 1] = r[i] + src[i]; return r; };
  a.poff = cum(a.npt); a.hoff = cum(a.nh);
  // vertex positions in local metres
  const N = a.dq.length / 2, px = new Float32Array(N), py = new Float32Array(N);
  for (let e = 0; e < m; e++) {
    let x = a.node[2 * a.u[e]], y = a.node[2 * a.u[e] + 1];
    for (let i = a.poff[e]; i < a.poff[e + 1]; i++) { x += a.dq[2 * i]; y += a.dq[2 * i + 1]; px[i] = (x / 1e6 - LON0) * MX; py[i] = (y / 1e6 - LAT0) * MY; }
  }
  return Object.assign(a, { px, py, m, nn: a.node.length / 2, names: head.names, freeway: head.freeway, classes: head.classes });
}

class Grid {                           // point index for "what is within r metres"
  constructor(x, y, cell) {
    this.x = x; this.y = y; this.c = cell; this.map = new Map();
    for (let i = 0; i < x.length; i++) { const k = this.key(x[i], y[i]), b = this.map.get(k); if (b) b.push(i); else this.map.set(k, [i]); }
  }
  key(x, y) { return (Math.floor(x / this.c) + 5000) * 20000 + Math.floor(y / this.c) + 5000; }
  near(x, y, r, f) {
    const c = this.c, R = r * r;
    for (let i = Math.floor((x - r) / c); i <= Math.floor((x + r) / c); i++) for (let j = Math.floor((y - r) / c); j <= Math.floor((y + r) / c); j++) {
      const b = this.map.get((i + 5000) * 20000 + j + 5000);
      if (b) for (const k of b) { const dx = this.x[k] - x, dy = this.y[k] - y; if (dx * dx + dy * dy <= R) f(k); }
    }
  }
}

function runSecPerM(g, pace) {         // Minetti (2002) cost of running on a slope, relative to flat
  const c = 155.4 * g ** 5 - 30.4 * g ** 4 - 43.3 * g ** 3 + 46.3 * g ** 2 + 19.5 * g + 3.6;
  return pace / 1000 * Math.max(c / 3.6, .85);
}
function bikeTable(power, mass) {      // seconds per metre for slopes -25 % … +25 %
  const t = new Float64Array(501);
  for (let i = 0; i <= 500; i++) {
    const g = -.25 + i * .001; let lo = .5, hi = 30;
    for (let k = 0; k < 50; k++) { const v = (lo + hi) / 2; if (v * (mass * 9.81 * (g + .005) + .5 * 1.2 * .34 * v * v) / .97 < power) lo = v; else hi = v; }
    t[i] = 1.06 / clamp(lo, 1.4, 12.5);
  }
  return t;
}
function smooth(h, sigma) {
  const r = Math.max(1, Math.round(4 * sigma)), w = [], n = h.length, out = new Float64Array(n); let s = 0;
  for (let k = -r; k <= r; k++) { const v = Math.exp(-(k * k) / (2 * sigma * sigma)); w.push(v); s += v; }
  for (let i = 0; i < n; i++) { let a = 0; for (let k = -r; k <= r; k++) a += w[k + r] * h[clamp(i + k, 0, n - 1)]; out[i] = a / s; }
  return out;
}
function climb(h, step) {              // smooth over ~60 m, ignore wiggles below 2 m
  if (h.length < 3) return 0;
  h = smooth(h, 30 / step); let up = 0, lo = h[0], hi = h[0];
  for (const x of h) {
    if (x > hi) hi = x; else if (hi - x > 2) { if (hi - lo > 2) up += hi - lo; lo = hi = x; }
    if (x < lo && hi - lo <= 2) lo = hi = x;
  }
  return up + (hi - lo > 2 ? hi - lo : 0);
}

class Engine {
  /* mine (optional): {bike: {edge: times used}, run: {...}}, from scripts/learn_roads.py */
  constructor(buf, favourites, mine) {
    const g = this.g = readGraph(buf), m = g.m;
    this.nx = new Float64Array(g.nn); this.ny = new Float64Array(g.nn);
    for (let i = 0; i < g.nn; i++) { this.nx[i] = (g.node[2 * i] / 1e6 - LON0) * MX; this.ny[i] = (g.node[2 * i + 1] / 1e6 - LAT0) * MY; }
    this.fav = {}; this.used = {};
    for (const mode of ["bike", "run"]) {
      const c = this.used[mode] = new Uint16Array(m); for (const [e, k] of Object.entries(mine?.[mode] || {})) c[e] = k;
      const s = new Set(favourites[mode]), ok = g.names.map(n => s.has(n));
      this.fav[mode] = Uint8Array.from({ length: m }, (_, e) => ok[g.name[e]]);
    }
    // slope at each interval between height samples, spanning up to 3 samples
    this.slope = new Float32Array(g.h.length); this.up = new Float32Array(m); this.down = new Float32Array(m);
    this.mx = new Float32Array(m); this.my = new Float32Array(m);
    for (let e = 0; e < m; e++) {
      const a = g.hoff[e], b = g.hoff[e + 1], st = g.length[e] / (b - a - 1);
      for (let i = a; i < b - 1; i++) {
        const lo = Math.max(i - 1, a), hi = Math.min(i + 2, b - 1);
        const s = this.slope[i] = clamp((g.h[hi] - g.h[lo]) / 10 / Math.max((hi - lo) * st, 8), -.25, .25);
        if (s > 0) this.up[e] += s * st; else this.down[e] -= s * st;
      }
      this.mx[e] = (this.nx[g.u[e]] + this.nx[g.v[e]]) / 2; this.my[e] = (this.ny[g.u[e]] + this.ny[g.v[e]]) / 2;
    }
  }

  time(q, e, back, tab) {
    const g = this.g, a = g.hoff[e], b = g.hoff[e + 1], st = g.length[e] / (b - a - 1); let t = 0;
    for (let i = a; i < b - 1; i++) {
      const s = back ? -this.slope[i] : this.slope[i];
      if (tab) { const p = (s + .25) * 1000, k = Math.min(499, Math.floor(p)); t += tab[k] + (tab[k + 1] - tab[k]) * (p - k); } else t += runSecPerM(s, q.pace);
    }
    return t * st;
  }

  feel(q, e) {
    const g = this.g, fav = this.fav[q.mode][e]; let f = FEEL[q.mode][g.classes[g.cls[e]]];
    // Your own roads: full effect from 8 activities. A road you use often is not marked down for fast traffic.
    const used = q.known ? this.used[q.mode][e] : 0, own = 1 - .55 * (q.known || 0) * Math.min(1, Math.log2(1 + used) / Math.log2(9));
    f *= fav ? Math.min(.6, own) * (used ? .9 : 1) : own;
    if (!fav && used < 3 && g.mph[e] >= (q.mode === "run" ? 40 : 45)) f *= 1.4;
    if (!q.unpaved && g.flags[e] & 16) f *= 12;
    return f;
  }

  nearest(lat, lon, mode) {
    const g = this.g, x = (lon - LON0) * MX, y = (lat - LAT0) * MY, bits = mode === "run" ? 3 : 12; let best = 1e18, n = -1;
    for (let e = 0; e < g.m; e++) if (g.flags[e] & bits) for (const k of [g.u[e], g.v[e]]) {
      const d = (this.nx[k] - x) ** 2 + (this.ny[k] - y) ** 2; if (d < best) { best = d; n = k; }
    }
    return { node: n, gap: Math.sqrt(best), x, y };
  }

  /* Directed sub-graph within `radius` of the start, with its search tools. */
  net(q, S, radius, byLen) {
    const g = this.g, tab = q.mode === "bike" ? bikeTable(q.power, q.mass) : null, bf = q.mode === "run" ? 1 : 4, bb = bf * 2, R2 = radius * radius;
    const id = new Int32Array(g.nn).fill(-1), ids = [], get = k => id[k] < 0 ? (id[k] = ids.push(k) - 1) : id[k];
    const E = [], rev = [], A = [], B = [], len = [], up = [], tim = [], base = [];
    const s = get(S.node);
    for (let e = 0; e < g.m; e++) {
      const fl = g.flags[e]; if (!(fl & (bf | bb))) continue;
      if ((this.mx[e] - S.x) ** 2 + (this.my[e] - S.y) ** 2 > R2) continue;
      const f = this.feel(q, e), L = g.length[e];
      for (const r of [0, 1]) if (fl & (r ? bb : bf)) {
        const u = r ? this.down[e] : this.up[e]; let b = L * f;
        if (q.terrain === "flat") b += u * 40;
        if (q.terrain === "hilly") b /= 1 + 6 * clamp((this.up[e] + this.down[e]) / Math.max(L, 30), 0, .1);
        E.push(e); rev.push(r); A.push(get(r ? g.v[e] : g.u[e])); B.push(get(r ? g.u[e] : g.v[e]));
        len.push(L); up.push(u); tim.push(this.time(q, e, r, tab)); base.push(b);
      }
    }
    const n = ids.length, m = E.length, size = byLen ? len : tim;
    const csr = key => { const p = new Int32Array(n + 1), o = new Int32Array(m); for (const k of key) p[k + 1]++; for (let i = 0; i < n; i++) p[i + 1] += p[i]; const c = p.slice(); for (let i = 0; i < m; i++) o[c[key[i]]++] = i; return [p, o]; };
    const F = csr(A), Bk = csr(B), X = Float32Array.from(ids, k => this.nx[k]), Y = Float32Array.from(ids, k => this.ny[k]);
    const deg = new Int32Array(n), favNode = new Uint8Array(n);
    for (let i = 0; i < m; i++) { deg[A[i]]++; deg[B[i]]++; if (this.fav[q.mode][E[i]] || (q.known && this.used[q.mode][E[i]] > 2)) favNode[A[i]] = 1; }
    const mids = new Grid(Float32Array.from(E, e => this.mx[e]), Float32Array.from(E, e => this.my[e]), 50);

    // Shortest paths, also adding up size, length and ascent along the tree.
    const heapN = new Int32Array(m + 2), heapD = new Float64Array(m + 2);
    const search = (w, src, fwd) => {
      const [ptr, ord] = fwd ? F : Bk, to = fwd ? B : A;
      const d = new Float64Array(n).fill(Infinity), via = new Int32Array(n).fill(-1), done = new Uint8Array(n);
      const sz = new Float64Array(n), ln = new Float64Array(n), as = new Float64Array(n);
      let c = 1; heapN[0] = src; heapD[0] = 0; d[src] = 0;
      while (c) {
        const x = heapN[0], dx = heapD[0]; c--;
        if (c) { const vn = heapN[c], vd = heapD[c]; let i = 0; for (;;) { let j = 2 * i + 1; if (j >= c) break; if (j + 1 < c && heapD[j + 1] < heapD[j]) j++; if (heapD[j] >= vd) break; heapD[i] = heapD[j]; heapN[i] = heapN[j]; i = j; } heapD[i] = vd; heapN[i] = vn; }
        if (done[x]) continue; done[x] = 1;
        if (x !== src) { const e = via[x], p = fwd ? A[e] : B[e]; sz[x] = sz[p] + size[e]; ln[x] = ln[p] + len[e]; as[x] = as[p] + up[e]; }
        for (let k = ptr[x]; k < ptr[x + 1]; k++) {
          const e = ord[k], y = to[e], nd = dx + w[e];
          if (nd < d[y]) { d[y] = nd; via[y] = e; let i = c++; while (i) { const p = (i - 1) >> 1; if (heapD[p] <= nd) break; heapD[i] = heapD[p]; heapN[i] = heapN[p]; i = p; } heapD[i] = nd; heapN[i] = y; }
        }
      }
      return { d, via, sz, ln, as };
    };
    const back = (t, x, root) => { const o = []; while (x !== root) { o.push(t.via[x]); x = A[t.via[x]]; } return o.reverse(); };
    const ahead = (t, x, root) => { const o = []; while (x !== root) { o.push(t.via[x]); x = B[t.via[x]]; } return o; };
    return { n, m, E, rev, A, B, len, up, tim, base, X, Y, deg, favNode, mids, s, search, back, ahead, F };
  }

  /* q: {lat, lon, mode, distance (m) | duration (s), terrain, unpaved, pace (s/km), power (W), mass (kg), n, seed} */
  loops(q, progress = () => {}) {
    q = Object.assign({ mode: "bike", terrain: "any", pace: 330, power: 180, mass: 82, n: 4, seed: 0 }, q);
    if (q.unpaved == null) q.unpaved = q.mode === "run";
    if (!q.distance === !q.duration) throw Error("Give a distance or a duration.");
    const g = this.g, rnd = rngFrom(q.seed), uni = (a, b) => a + (b - a) * rnd(), byLen = !!q.distance;
    const S = this.nearest(q.lat, q.lon, q.mode);
    if (S.gap > 800) throw Error("The start is too far from a road or path on this map. Move it.");
    const target = q.distance || q.duration, reach = q.distance || q.duration * (q.mode === "run" ? 1100 / q.pace : 10);

    const N = this.net(q, S, reach / 2 + 200, byLen), { n, E, rev, A, B, len, up, tim, base, X, Y, deg, favNode, mids, s, search, back, ahead } = N;
    const jit = () => Float64Array.from(base, b => b * uni(.85, 1.15));

    const want = q.terrain === "any" ? 0 : CLIMB[q.mode][q.terrain], found = [], dirs = 14, first = uni(0, 2 * Math.PI);
    const T0 = search(jit(), s, true);
    for (let j = 0; j < dirs; j++) {
      progress((j + 1) / (dirs + 1));
      const th = first + 2 * Math.PI * j / dirs, frac = uni(.18, .42), c = [], cw = []; let sum = 0;
      for (let x = 0; x < n; x++) {
        if (deg[x] <= 4 || T0.d[x] === Infinity || Math.abs(T0.sz[x] / target - frac) >= .05) continue;
        const da = Math.atan2(Y[x] - Y[s], X[x] - X[s]) - th; if (Math.cos(da) < Math.cos(.35)) continue;
        const w = (favNode[x] ? 6 : 1) * Math.exp(byLen ? -3 * T0.d[x] / Math.max(T0.sz[x], 1) : 0); c.push(x); cw.push(w); sum += w;
      }
      if (!c.length) continue;
      let r = rnd() * sum, i = 0; while (i < c.length - 1 && (r -= cw[i]) > 0) i++;
      const a = c[i], leg1 = back(T0, a, s), w1 = jit(), hit = new Set(leg1); let b1 = 0;
      for (const e of leg1) { b1 += base[e]; const x = mids.x[e], y = mids.y[e]; if (Math.hypot(x - X[s], y - Y[s]) > 150) mids.near(x, y, 35, k => hit.add(k)); }
      for (const e of hit) w1[e] *= 6;
      const T1 = search(w1, a, true), T2 = search(w1, s, false), bs = [];
      for (let x = 0; x < n; x++) {
        if (deg[x] <= 4 || T1.d[x] === Infinity || T2.d[x] === Infinity) continue;
        if (Math.abs((T0.sz[a] + T1.sz[x] + T2.sz[x]) / target - 1) >= .06) continue;
        const L = T0.ln[a] + T1.ln[x] + T2.ln[x]; let v = (b1 + T1.d[x] + T2.d[x]) / L;
        if (want) { const rate = (T0.as[a] + T1.as[x] + T2.as[x]) / L * 1000; v += (q.terrain === "flat" ? Math.max(rate - want, 0) : Math.max(want * 1.4 - rate, 0)) / want * .8; }
        bs.push([v, x]);
      }
      bs.sort((p, r) => p[0] - r[0]); const picks = [];
      for (const [, x] of bs.slice(0, 400)) { if (picks.every(y => Math.hypot(X[x] - X[y], Y[x] - Y[y]) > reach * .04)) picks.push(x); if (picks.length === 7) break; }
      for (const x of picks) {
        const o = this.finish(q, leg1.concat(back(T1, x, a), ahead(T2, x, s)), E, rev, len, tim, target, want);
        if (o) found.push(o);
      }
    }
    found.sort((a, b) => a.score - b.score);
    const out = [];
    for (const f of found) {
      if (out.every(o => { let c = 0; for (const k of f.cells) if (o.cells.has(k)) c++; return c / Math.min(f.cells.size, o.cells.size) < .6; })) out.push(f);
      if (out.length === q.n) break;
    }
    progress(1);
    return out.map(o => this.describe(o, q));
  }

  finish(q, path, E, rev, len, tim, target, want) {
    const st = [];                                       // remove dead-end spurs
    for (const p of path) { const t = st[st.length - 1]; if (st.length && E[t] === E[p] && rev[t] !== rev[p]) st.pop(); else st.push(p); }
    if (st.length < 4) return null;
    let L = 0, T = 0, feel = 0;
    for (const p of st) { L += len[p]; T += tim[p]; feel += this.feel(q, E[p]) * len[p]; }
    const err = Math.abs((q.distance ? L : T) / target - 1); if (err > .1) return null;
    const ed = st.map(p => E[p]), rv = st.map(p => rev[p]), { x, y, h, step } = this.profile(ed, rv), n = x.length;
    const gr = new Grid(x, y, 25); let rep = 0;          // ground used twice
    for (let i = 0; i < n; i++) { let hit = false; gr.near(x[i], y[i], 25, k => { const f = Math.abs(k - i); if (Math.min(f, n - f) * step > 250) hit = true; }); if (hit) rep++; }
    let turns = 0, was = false; const hd = i => Math.atan2(y[i + 2] - y[i], x[i + 2] - x[i]);
    for (let i = 0; i + 4 < n; i++) { const sharp = Math.cos(hd(i + 2) - hd(i)) < Math.cos(50 * Math.PI / 180); if (sharp && !was) turns++; was = sharp; }
    const ascent = climb(h, step), rate = ascent / L * 1000, cells = new Set();
    for (let i = 0; i < n; i++) cells.add(Math.floor(x[i] / 60) * 100000 + Math.floor(y[i] / 60));
    let score = 5 * Math.max(err - .01, 0) + 3 * rep / n + .8 * feel / L + (q.mode === "bike" ? .12 : .05) * turns / (L / 1000);
    if (want) score += (q.terrain === "flat" ? Math.max(rate - want, 0) : Math.max(want - rate, 0)) / want * 1.2;
    return { score, distance: L, duration: T, ascent, repeat: rep / n, ed, rv, cells, h, step };
  }

  line(ed, rv, open) {                                       // vertices of the route, in metres
    const g = this.g, x = [], y = [], hh = [];
    ed.forEach((e, k) => {
      const a = g.poff[e], b = g.poff[e + 1], ha = g.hoff[e], hn = g.hoff[e + 1] - ha - 1; let c = [0];
      for (let i = a + 1; i < b; i++) c.push(c[c.length - 1] + Math.hypot(g.px[i] - g.px[i - 1], g.py[i] - g.py[i - 1]));
      const T = c[c.length - 1] || 1, pts = [];
      // merge drawn vertices and height samples so that no height detail is lost
      for (let i = a; i < b; i++) pts.push([c[i - a] / T, g.px[i], g.py[i]]);
      for (let s = 1, i = 1; s < hn; s++) { const t = s / hn; while (c[i] / T < t) i++; const f = (t * T - c[i - 1]) / (c[i] - c[i - 1] || 1); pts.push([t, g.px[a + i - 1] + f * (g.px[a + i] - g.px[a + i - 1]), g.py[a + i - 1] + f * (g.py[a + i] - g.py[a + i - 1])]); }
      pts.sort((p, q) => p[0] - q[0]); if (rv[k]) pts.reverse(); pts.pop();
      for (const [t, X, Y] of pts) { const p = t * hn, i = Math.min(hn - 1, Math.floor(p)); x.push(X); y.push(Y); hh.push((g.h[ha + i] + (g.h[ha + i + 1] - g.h[ha + i]) * (p - i)) / 10); }
    });
    if (open) { const e = ed[ed.length - 1], r = rv[rv.length - 1], i = r ? g.poff[e] : g.poff[e + 1] - 1, k = r ? g.hoff[e] : g.hoff[e + 1] - 1; x.push(g.px[i]); y.push(g.py[i]); hh.push(g.h[k] / 10); }
    else { x.push(x[0]); y.push(y[0]); hh.push(hh[0]); }
    const d = [0]; for (let i = 1; i < x.length; i++) d.push(d[i - 1] + Math.hypot(x[i] - x[i - 1], y[i] - y[i - 1]));
    return { x, y, h: hh, d };
  }

  profile(ed, rv) {                                      // even ~20 m spacing
    const l = this.line(ed, rv), D = l.d[l.d.length - 1], n = Math.max(4, Math.floor(D / 20)), x = new Float32Array(n), y = new Float32Array(n), h = new Float64Array(n);
    for (let k = 0, i = 1; k < n; k++) { const t = D * k / (n - 1); while (i < l.d.length - 1 && l.d[i] < t) i++; const f = clamp((t - l.d[i - 1]) / (l.d[i] - l.d[i - 1] || 1), 0, 1); x[k] = l.x[i - 1] + f * (l.x[i] - l.x[i - 1]); y[k] = l.y[i - 1] + f * (l.y[i] - l.y[i - 1]); h[k] = l.h[i - 1] + f * (l.h[i] - l.h[i - 1]); }
    return { x, y, h, step: D / (n - 1) };
  }

  /* Hill repeats. blocks: [{kind, time, watts, speed}], from planBlocks().
     Warm up to the foot of a climb, efforts up, recoveries down, cool down home. */
  hills(q, blocks, progress = () => {}) {
    q = Object.assign({ mode: "bike", terrain: "any", pace: 330, power: 180, mass: 82, n: 4, seed: 0 }, q);
    if (q.unpaved == null) q.unpaved = q.mode === "run";
    const g = this.g, bike = q.mode === "bike", work = blocks.filter(b => b.kind === "work"), longest = Math.max(...work.map(b => b.time));
    const sum = k => blocks.filter(b => b.kind === k).reduce((a, b) => a + b.time, 0), W = sum("warm"), C = sum("cool");
    const S = this.nearest(q.lat, q.lon, q.mode); if (S.gap > 800) throw Error("The start is too far from a road or path on this map. Move it.");
    const speed = bike ? 7 : 1000 / q.pace, radius = clamp(Math.max(W, C, 1200) * speed * 1.1, 2500, 26000);
    const N = this.net(q, S, radius, false), { n, E, rev, A, B, len, up, tim, base, X, Y, deg, mids, s, search, back, ahead, F } = N, rnd = rngFrom(q.seed + 1);
    const T0 = search(base, s, true), H0 = search(base, s, false); progress(.15);

    // seconds per metre going up with effort k, and coming down easy
    const tables = work.map(b => bike ? bikeTable(b.watts || q.power / .7, q.mass) : null);
    const upSec = (k, gr) => { if (bike) { const p = (clamp(gr, -.25, .25) + .25) * 1000, i = Math.min(499, Math.floor(p)); return tables[k][i] + (tables[k][i + 1] - tables[k][i]) * (p - i); } return runSecPerM(gr, work[k].speed ? 1000 / work[k].speed : q.pace * .85); };
    const downSec = gr => bike ? 1 / clamp(6 + 60 * gr, 4, 9) : q.pace * 1.1 / 1000, TURN = bike ? 8 : 3;
    const kL = work.reduce((a, b, i) => b.time > work[a].time ? i : a, 0);

    // Walk uphill from every node that starts a two-way climb.
    const two = new Uint8Array(E.length), gradeOf = i => up[i] / Math.max(len[i], 1), bits = bike ? 12 : 3, hdA = new Float32Array(E.length), hdB = new Float32Array(E.length);
    for (let i = 0; i < E.length; i++) {
      const e = E[i], a = g.poff[e], b = g.poff[e + 1] - 1, h = (p, r) => Math.atan2(g.py[r] - g.py[p], g.px[r] - g.px[p]);
      two[i] = (g.flags[e] & bits) === bits && base[i] / len[i] < (bike ? 2 : 3); hdA[i] = rev[i] ? h(b, b - 1) : h(a, a + 1); hdB[i] = rev[i] ? h(a + 1, a) : h(b - 1, b);
    }
    const downOf = i => rev[i] ? this.up[E[i]] : this.down[E[i]], cand = [], seenAt = new Map();
    for (let i = 0; i < E.length; i++) {
      if (!two[i] || gradeOf(i) < .025 || T0.d[A[i]] === Infinity || H0.d[A[i]] === Infinity) continue;
      const reachT = T0.sz[A[i]]; if (reachT > Math.max(W, 900) * 1.5) continue;
      const path = [i], used = new Set([E[i]]); let L = len[i], u = up[i], dn = downOf(i), t = len[i] * upSec(kL, gradeOf(i)), dip = 0, cur = i, junc = 0, feel = base[i];
      while (t < longest * 2.6 && path.length < 600) {
        let best = -1, bc = 1.5;
        for (let k = F[0][B[cur]]; k < F[0][B[cur] + 1]; k++) { const j = F[1][k]; if (!two[j] || used.has(E[j])) continue; const c = 1 - Math.cos(hdA[j] - hdB[cur]) + (g.name[E[j]] === g.name[E[cur]] ? 0 : .6); if (c < bc) { bc = c; best = j; } }
        if (best < 0) break;
        const net = up[best] - downOf(best); dip = net < 0 ? dip - net : Math.max(0, dip - net); if (dip > 6 || (len[best] > 150 && net / len[best] < .012)) break;
        if (deg[A[best]] > 4) junc++; path.push(best); used.add(E[best]); cur = best; L += len[best]; u += up[best]; dn += downOf(best); feel += base[best]; t += len[best] * upSec(kL, net / Math.max(len[best], 1));
      }
      const gr = (u - dn) / L; if (t < longest || gr < .025 || gr > (bike ? .11 : .16)) continue;
      const ideal = .06, late = Math.max(0, reachT - W) / Math.max(W, 600), sc = Math.abs(gr - ideal) * 12 + dn / u * 4 + junc / (L / 1000) * .06 + .5 * feel / L + 1.5 * late + (t < longest * 1.25 ? .15 : 0);
      const key = Math.round(X[A[i]] / 400) + "," + Math.round(Y[A[i]] / 400), old = seenAt.get(key); if (!old || sc < old.sc) seenAt.set(key, { sc, path });
    }
    cand.push(...seenAt.values()); cand.sort((a, b) => a.sc - b.sc); progress(.5);
    if (!cand.length) throw Error(`I found no climb near the start that is long enough for a ${Math.round(longest / 60)}-minute effort. Move the start nearer to the hills, or choose One loop.`);

    // Try the repeats on the best climbs.
    const sims = [];
    for (const c of cand.slice(0, 80)) {
      const l = this.line(c.path.map(p => E[p]), c.path.map(p => rev[p]), true), D = l.d[l.d.length - 1], M = Math.max(4, Math.round(D / 10)), st = D / M, h = new Float64Array(M + 1);
      for (let k = 0, i = 1; k <= M; k++) { const t = k * st; while (i < l.d.length - 1 && l.d[i] < t) i++; h[k] = l.h[i - 1] + clamp((t - l.d[i - 1]) / (l.d[i] - l.d[i - 1] || 1), 0, 1) * (l.h[i] - l.h[i - 1]); }
      const hs = smooth(h, 3), gr = k => (hs[k + 1] - hs[k]) / st, td = new Float64Array(M + 1); for (let k = 0; k < M; k++) td[k + 1] = td[k] + st * downSec(-gr(k));
      const sim = strict => {           // strict: turn as soon as the rest time is over, even part of the way down
        const ph = []; let p = 0, k = 0, off = 0, seg = 0;
        for (let bi = 0; bi < blocks.length; bi++) {
          const b = blocks[bi]; if (b.kind !== "work") continue;
          let t = 0, x = p; while (x < M && t < b.time) t += st * upSec(k, gr(x++)); if (t < b.time * .97) return null;
          ph.push({ kind: "work", from: p * st, to: x * st, time: b.time, want: b.time }); k++;
          const r = blocks[bi + 1], last = k === work.length, want = r && r.kind === "rest" ? r.time : 0; let y = x, dt = TURN;
          if (last) { ph.push({ kind: "cool", from: x * st, to: 0, time: td[x] }); break; }
          while (y > 0 && !(strict && dt >= want)) { y--; dt += td[y + 1] - td[y]; }
          const took = Math.max(dt, want); ph.push({ kind: "rest", from: x * st, to: y * st, time: took, want, spin: Math.max(0, want - dt) }); off += Math.abs(took - want); seg += want; p = y;
        }
        return { ph, off: seg ? off / seg : 0, strict };
      };
      const full = sim(false), part = sim(true); if (!full && !part) continue;
      const r = full && (full.off <= .2 || !part) ? full : part;
      const top = Math.max(...r.ph.map(p => Math.max(p.from, p.to))), mm = Math.min(M, Math.round(top / st));
      let v = 0; const avg = (hs[mm] - hs[0]) / (mm * st); for (let k = 0; k < mm; k++) v += (gr(k) - avg) ** 2;
      sims.push({ ...r, l, D, top, avg, gain: hs[mm] - hs[0], path: c.path, rough: Math.sqrt(v / mm), score: c.sc + r.off * 2 + Math.sqrt(v / mm) * 10 });
    }
    sims.sort((a, b) => a.score - b.score); if (!sims.length) throw Error("The climbs near the start are too short for this workout. Move the start, or choose One loop."); progress(.65);

    // Get there and back in about the warm-up and cool-down time.
    const chosen = []; for (const c of sims) { const f = A[c.path[0]], mid = c.path[Math.floor(c.path.length / 3)]; if (chosen.every(o => Math.hypot(X[f] - o.x, Y[f] - o.y) > (bike ? 1200 : 500) && !o.set.has(E[mid]) && !c.path.slice(0, 15).some(p => o.set.has(E[p])))) chosen.push(Object.assign(c, { x: X[f], y: Y[f], set: new Set(c.path.map(p => E[p])) })); if (chosen.length === q.n * (q.seed + 1)) break; }
    const pick = chosen.slice(q.n * q.seed); if (!pick.length) throw Error("There are no more good climbs near this start.");
    return pick.map((c, ci) => {
      const foot = A[c.path[0]], onHill = new Set(); for (const p of c.path) { onHill.add(p); mids.near(mids.x[p], mids.y[p], 20, k => onHill.add(k)); }
      const w0 = Float64Array.from(base, (b, i) => onHill.has(i) ? b * 5 : b * (1 + .2 * rnd()));
      const via = (from, to, w, goal) => {            // a path of about `goal` seconds, by one via point
        const P = search(w, from, true), direct = back(P, to, from); if (P.sz[to] >= goal * .92) return direct;
        const w2 = w.slice(); for (const e of direct) w2[e] *= 1.6; const R = search(w2, to, false); let best = null;
        const cs = []; for (let x = 0; x < n; x++) { if (deg[x] <= 4 || P.d[x] === Infinity || R.d[x] === Infinity) continue; const t = P.sz[x] + R.sz[x], er = Math.abs(t / goal - 1); if (er < .12) cs.push([(P.d[x] + R.d[x]) / (P.ln[x] + R.ln[x]) + er * 2, x]); }
        cs.sort((a, b) => a[0] - b[0]);
        for (let i = 0; i < cs.length && i < 1500; i += Math.ceil(Math.min(cs.length, 1500) / 40)) {
          const raw = back(P, cs[i][1], from).concat(ahead(R, cs[i][1], to)), st = []; for (const p of raw) { const t = st[st.length - 1]; if (st.length && E[t] === E[p] && rev[t] !== rev[p]) st.pop(); else st.push(p); }
          const t = st.reduce((a, p) => a + tim[p], 0), cnt = new Set(st.map(p => E[p])), sc = cs[i][0] + Math.abs(t / goal - 1) * 3 + (1 - cnt.size / Math.max(st.length, 1)) * 5; if (!best || sc < best.sc) best = { sc, st };
        }
        return best && best.st.length ? best.st : direct;
      };
      const go = via(s, foot, w0, W), w3 = w0.slice(); for (const e of go) mids.near(mids.x[e], mids.y[e], 35, k => { w3[k] = w0[k] * 3; });
      const hillDown = c.ph[c.ph.length - 1].time, home = via(foot, s, w3, Math.max(0, C - hillDown)); progress(.65 + .35 * (ci + 1) / pick.length);
      // Put the whole route together.
      const pts = [], ph = []; let d = 0, time = 0;
      const push = (x, y, h) => { const o = pts[pts.length - 1]; if (o) { const s = Math.hypot(x - o[0], y - o[1]); if (s < .05) return; d += s; } pts.push([x, y, h, d]); };
      const cut = (a, b) => { const l = c.l, at = t => { let i = l.d.findIndex(v => v >= t); if (i < 1) i = i < 0 ? l.d.length - 1 : 1; const f = clamp((t - l.d[i - 1]) / (l.d[i] - l.d[i - 1] || 1), 0, 1); return [0, 1, 2].map(k => { const v = [l.x, l.y, l.h][k]; return v[i - 1] + f * (v[i] - v[i - 1]); }); };
        const lo = Math.min(a, b), hi = Math.max(a, b), mid = []; for (let i = 0; i < l.d.length; i++) if (l.d[i] > lo && l.d[i] < hi) mid.push([l.x[i], l.y[i], l.h[i]]); const all = [at(lo), ...mid, at(hi)]; if (b < a) all.reverse(); for (const p of all) push(...p); };
      const road = p => { if (!p.length) return; const l = this.line(p.map(i => E[i]), p.map(i => rev[i]), true); l.x.forEach((x, i) => push(x, l.y[i], l.h[i])); };
      const phase = (kind, t, f, extra) => { const from = d; f(); time += t; ph.push(Object.assign({ kind, from, to: d, time: t }, extra)); };
      const secs = p => p.reduce((a, i) => a + tim[i], 0);
      phase("warm", secs(go), () => road(go));
      for (const p of c.ph) if (p.kind !== "cool") phase(p.kind, p.time, () => cut(p.from, p.to), { want: p.want, spin: p.spin || 0 });
      phase("cool", hillDown + secs(home), () => { cut(c.ph[c.ph.length - 1].from, 0); road(home); });
      const nm = {}; for (const p of c.path) { const l = g.names[g.name[E[p]]]; if (l) nm[l] = (nm[l] || 0) + len[p]; }
      const name = (Object.entries(nm).sort((a, b) => b[1] - a[1])[0] || ["Unnamed climb"])[0], by = new Map(); let unpaved = 0;
      for (const p of go.concat(home)) { const e = E[p], l = g.names[g.name[e]]; if (l) by.set(l, (by.get(l) || 0) + len[p]); if (g.flags[e] & 16) unpaved += len[p]; }
      const M = Math.max(4, Math.floor(d / 20)), hh = new Float64Array(M); for (let k = 0, i = 1; k < M; k++) { const t = d * k / (M - 1); while (i < pts.length - 1 && pts[i][3] < t) i++; hh[k] = pts[i - 1][2] + clamp((t - pts[i - 1][3]) / (pts[i][3] - pts[i - 1][3] || 1), 0, 1) * (pts[i][2] - pts[i - 1][2]); }
      return { score: c.score, distance: d, duration: time, ascent: climb(hh, d / (M - 1)), repeat: 0, unpaved, known: this.share(q, go.concat(c.path, home).map(p => E[p])), roads: [...by].sort((a, b) => b[1] - a[1]).slice(0, 6), phases: ph,
        climb: { name, length: c.top, grade: c.avg, gain: c.gain, partial: c.strict && c.ph.some(p => p.kind === "rest" && p.to > 30), restOff: c.off },
        coords: pts.map(p => [+(p[1] / MY + LAT0).toFixed(6), +(p[0] / MX + LON0).toFixed(6), +p[2].toFixed(1), Math.round(p[3])]) };
    });
  }

  /* One loop as long as the workout; prefer loops where efforts miss the descents and sharp corners. */
  workoutLoop(q, blocks, progress) {
    const total = blocks.reduce((a, b) => a + b.time, 0), all = this.loops(Object.assign({}, q, { duration: total, distance: undefined, n: 12 }), progress);
    const tab = q.mode === "bike" ? bikeTable(q.power, q.mass) : null;
    for (const l of all) {
      const c = l.coords, T = [0]; for (let i = 1; i < c.length; i++) { const d = c[i][3] - c[i - 1][3], j = Math.max(0, i - 3), k = Math.min(c.length - 1, i + 2), gr = clamp((c[k][2] - c[j][2]) / Math.max(c[k][3] - c[j][3], 20), -.25, .25); T.push(T[i - 1] + d * (tab ? tab[Math.round((gr + .25) * 1000)] : runSecPerM(gr, q.pace))); }
      const f = T[T.length - 1] / total; l.phases = []; let t = 0, i = 0, bad = 0, sum = 0;
      for (const b of blocks) {
        const a = i; t += b.time; while (i < c.length - 1 && T[i] < t * f) { if (b.kind === "work") { const j = Math.max(0, i - 4), k = Math.min(c.length - 1, i + 4), gr = (c[k][2] - c[j][2]) / Math.max(c[k][3] - c[j][3], 20), dt = T[i + 1] - T[i]; sum += dt; if (gr < -.02) bad += dt; } i++; }
        l.phases.push({ kind: b.kind, from: c[a][3], to: c[i][3], time: b.time * f, want: b.time });
      }
      l.downhill = sum ? bad / sum : 0; l.score += l.downhill * 3;
    }
    return all.sort((a, b) => a.score - b.score).slice(0, q.n || 4);
  }

  share(q, edges) {                                      // part of the distance on roads you have used
    let a = 0, b = 0; for (const e of edges) { b += this.g.length[e]; if (this.used[q.mode][e]) a += this.g.length[e]; } return b ? a / b : 0;
  }

  describe(o, q) {
    const g = this.g, by = new Map(); let unpaved = 0;
    for (const e of o.ed) { const nm = g.names[g.name[e]]; if (nm) by.set(nm, (by.get(nm) || 0) + g.length[e]); if (g.flags[e] & 16) unpaved += g.length[e]; }
    const l = this.line(o.ed, o.rv), sm = smooth(o.h, 1.5), at = d => { const p = Math.min(d / o.step, sm.length - 1), i = Math.min(sm.length - 2, Math.floor(p)); return sm[i] + (sm[i + 1] - sm[i]) * (p - i); };
    return { score: o.score, distance: o.distance, duration: o.duration, ascent: o.ascent, repeat: o.repeat, unpaved, known: this.share(q, o.ed),
      edges: o.ed, reversed: o.rv,
      coords: l.x.map((x, i) => [+(l.y[i] / MY + LAT0).toFixed(6), +(x / MX + LON0).toFixed(6), +at(l.d[i]).toFixed(1), Math.round(l.d[i])]),
      roads: [...by].sort((a, b) => b[1] - a[1]).slice(0, 6) };
  }
}

if (typeof module !== "undefined") module.exports = { Engine, readGraph, climb };
if (typeof WorkerGlobalScope !== "undefined" && self instanceof WorkerGlobalScope) {
  let eng;
  onmessage = ({ data }) => {
    try {
      if (data.graph) { eng = new Engine(data.graph, data.favourites, data.mine); postMessage({ ready: true }); return; }
      const t = Date.now(), pr = p => postMessage({ id: data.id, progress: p });
      const loops = data.blocks ? eng[data.style === "loop" ? "workoutLoop" : "hills"](data.q, data.blocks, pr) : eng.loops(data.q, pr);
      postMessage({ id: data.id, loops, ms: Date.now() - t });
    } catch (e) { postMessage({ id: data.id, error: e.message }); }
  };
}
