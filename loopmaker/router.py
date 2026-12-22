"""Loop generator.

A loop is start -> A -> B -> start. For each of many A points we run two shortest-path
searches (from A outward, and from everywhere back to the start). Together they give the full
size of the loop for *every possible* B at once, so we can pick the B points that hit the
target distance or time. Edges near the outbound leg are made expensive, so the loop comes back another way.
"""
import json
from dataclasses import dataclass, field
from functools import lru_cache
import numpy as np
from scipy.ndimage import gaussian_filter1d
from scipy.sparse import csr_matrix
from scipy.sparse.csgraph import dijkstra
from scipy.spatial import cKDTree
from .area import CLASSES, GRAPH, LAT0, LON0, MX, MY, read


# How long 1 m of each road type "feels". Lower is nicer.
FEEL = {
    "bike": dict(cycleway=.85, path=1.2, track=1.3, footway=1.5, sidewalk=3, crosswalk=1.5, pedestrian=2, bridleway=9, steps=30,
                 living_street=1.2, residential=1.2, unclassified=.95, tertiary=.95, secondary=1.1, primary=1.5, trunk=2.2, service=1.7),
    "run": dict(cycleway=.8, path=.75, track=.75, footway=.85, sidewalk=1.1, crosswalk=1, pedestrian=.9, bridleway=.8, steps=1.5,
                living_street=.95, residential=1, unclassified=1.05, tertiary=1.2, secondary=1.45, primary=1.9, trunk=4, service=1.2),
}
CLIMB_M_PER_KM = {"bike": dict(flat=5, hilly=18), "run": dict(flat=6, hilly=30)}


@dataclass
class Request:
    lat: float
    lon: float
    mode: str = "bike"                 # bike | run
    distance_m: float | None = None    # give distance or duration
    duration_s: float | None = None
    terrain: str = "any"               # flat | hilly | any
    unpaved: bool | None = None        # default: runs yes, rides no
    pace_s_per_km: float = 330         # flat running pace
    power_w: float = 180               # steady riding power
    mass_kg: float = 82                # rider + bike
    n: int = 4
    seed: int = 0


def run_seconds_per_m(grade, pace):
    """Minetti (2002) energy cost of running on a slope, relative to flat."""
    g = np.clip(grade, -.3, .3)
    cost = 155.4 * g**5 - 30.4 * g**4 - 43.3 * g**3 + 46.3 * g**2 + 19.5 * g + 3.6
    return pace / 1000 * np.maximum(cost / 3.6, .85)   # people do not use all the free downhill speed


@lru_cache(8)
def _speed_table(power, mass):
    gr = np.linspace(-.25, .25, 501)
    lo, hi = np.full(gr.shape, .5), np.full(gr.shape, 30.0)
    for _ in range(50):
        v = (lo + hi) / 2
        need = v * (mass * 9.81 * (gr + .005) + .5 * 1.2 * .34 * v * v) / .97
        lo, hi = np.where(need < power, v, lo), np.where(need < power, hi, v)
    return gr, np.clip(lo, 1.4, 12.5)   # 12.5 m/s = 28 mph limit for descents


def bike_seconds_per_m(grade, power, mass):
    gr, v = _speed_table(power, mass)
    return 1.06 / np.interp(grade, gr, v)   # 6 % for corners, lights and stops


def climb(h, step):
    """Total ascent of a height profile: smooth over ~60 m, then ignore wiggles below 2 m."""
    if len(h) < 3: return 0.0
    h = gaussian_filter1d(h, 60 / step / 2, mode="nearest")
    up, lo, hi = 0.0, h[0], h[0]
    for x in h.tolist():
        if x > hi: hi = x
        elif hi - x > 2:
            if hi - lo > 2: up += hi - lo
            lo = hi = x
        if x < lo and hi - lo <= 2: lo = hi = x
    return float(up + (hi - lo if hi - lo > 2 else 0))


class Router:
    def __init__(self, path=GRAPH):
        head, a = read(path)
        self.names = head["names"]
        self.node = a["node"].reshape(-1, 2) / 1e6
        self.u, self.v, self.length, self.name, self.cls, self.mph = (a[k] for k in ("u", "v", "length", "name", "cls", "mph"))
        self.acc = (a["flags"][:, None] >> np.arange(4) & 1).astype(bool); self.unpaved = (a["flags"] & 16) > 0
        self.h = a["h"] / 10
        self.poff, self.hoff = np.r_[0, np.cumsum(a["npt"], dtype=np.int64)], np.r_[0, np.cumsum(a["nh"], dtype=np.int64)]
        run = np.cumsum(a["dq"].reshape(-1, 2), axis=0, dtype=np.int64); f = self.poff[:-1]
        self.pts = (run + np.repeat(a["node"].reshape(-1, 2)[self.u] - run[f], a["npt"], axis=0)) / 1e6
        # positions of the height samples: evenly spaced along each edge
        pm = (self.pts - [LON0, LAT0]) * [MX, MY]
        d = np.r_[0, np.hypot(*np.diff(pm, axis=0).T)]; d[f] = 1; c = np.cumsum(d)
        c0, c1 = np.repeat(c[f], a["nh"]), np.repeat(c[self.poff[1:] - 1], a["nh"])
        k = np.arange(len(self.h)) - np.repeat(self.hoff[:-1], a["nh"])
        at = c0 + (c1 - c0) * k / np.repeat(a["nh"] - 1.0, a["nh"])
        self.sxy = np.c_[np.interp(at, c, pm[:, 0]), np.interp(at, c, pm[:, 1])]
        fav = json.loads((GRAPH.parent / "favourites.json").read_text())
        nm = np.array(self.names)
        self.fav = {m: np.isin(nm, fav[m])[self.name] for m in ("bike", "run")}
        self.nxy = (self.node - [LON0, LAT0]) * [MX, MY]
        m = len(self.u)
        # slopes between height samples, smoothed inside each edge by spanning up to 3 samples
        cnt = np.diff(self.hoff)
        eid = np.repeat(np.arange(m), cnt)
        self.step = self.length / (cnt - 1)
        first = np.ones(len(self.h), bool); first[self.hoff[1:] - 1] = False
        self.gi = np.flatnonzero(first); self.ge = eid[self.gi]
        lo = np.maximum(self.gi - 1, self.hoff[self.ge]); hi = np.minimum(self.gi + 2, self.hoff[self.ge + 1] - 1)
        self.slope = (self.h[hi] - self.h[lo]) / np.maximum((hi - lo) * self.step[self.ge], 8.0)
        self.slope = np.clip(self.slope, -.25, .25)
        rise = self.slope * self.step[self.ge]
        self.up = np.bincount(self.ge, np.maximum(rise, 0), m)
        self.down = np.bincount(self.ge, np.maximum(-rise, 0), m)
        self.mid = (self.nxy[self.u] + self.nxy[self.v]) / 2
        self.trees = {}
        for mode, k in (("run", 0), ("bike", 2)):
            nodes = np.unique(np.r_[self.u[self.acc[:, k:k + 2].any(1)], self.v[self.acc[:, k:k + 2].any(1)]])
            self.trees[mode] = nodes, cKDTree(self.nxy[nodes])

    def edge_time(self, q, back):
        s = -self.slope if back else self.slope
        per = run_seconds_per_m(s, q.pace_s_per_km) if q.mode == "run" else bike_seconds_per_m(s, q.power_w, q.mass_kg)
        return np.bincount(self.ge, per * self.step[self.ge], len(self.u))

    def feel(self, q):
        f = np.array([FEEL[q.mode][c] for c in CLASSES])[self.cls]
        fast = (self.mph >= (40 if q.mode == "run" else 45)) & ~self.fav[q.mode]
        f = f * np.where(fast, 1.4, 1) * np.where(self.fav[q.mode], .6, 1)
        unpaved_ok = q.unpaved if q.unpaved is not None else q.mode == "run"
        if not unpaved_ok: f = f * np.where(self.unpaved, 12.0, 1)
        return f

    # ---- main ------------------------------------------------------------------------------
    def loops(self, q: Request):
        if bool(q.distance_m) == bool(q.duration_s): raise ValueError("Give a distance or a duration (one of them).")
        if q.mode not in FEEL or q.terrain not in ("flat", "hilly", "any"): raise ValueError("Unknown mode or terrain.")
        rng = np.random.default_rng(q.seed)
        s_xy = np.array([(q.lon - LON0) * MX, (q.lat - LAT0) * MY])
        nodes, tree = self.trees[q.mode]
        gap, i = tree.query(s_xy)
        if gap > 800: raise ValueError("The start is outside the map area or too far from a road.")
        target = q.distance_m or q.duration_s
        reach = q.distance_m or q.duration_s * (1000 / q.pace_s_per_km * 1.1 if q.mode == "run" else 10)

        # Directed sub-graph: only what lies within half the loop length.
        k = 0 if q.mode == "run" else 2
        near = np.hypot(*(self.mid - s_xy).T) < reach / 2 + 200
        f, b = np.flatnonzero(near & self.acc[:, k]), np.flatnonzero(near & self.acc[:, k + 1])
        E = np.r_[f, b]; rev = np.r_[np.zeros(len(f), bool), np.ones(len(b), bool)]
        a_, b_ = np.where(rev, self.v[E], self.u[E]), np.where(rev, self.u[E], self.v[E])
        ids, inv = np.unique(np.r_[a_, b_, nodes[i]], return_inverse=True)
        n, A_, B_, s = len(ids), inv[:len(E)], inv[len(E):2 * len(E)], inv[-1]
        length = self.length[E].astype(float)
        up = np.where(rev, self.down[E], self.up[E])
        tf, tb = self.edge_time(q, False), self.edge_time(q, True)
        time = np.where(rev, tb[E], tf[E])
        size = length if q.distance_m else time
        base = length * self.feel(q)[E]
        if q.terrain == "flat": base = base + up * 40
        if q.terrain == "hilly": base = base / (1 + 6 * np.clip((up + np.where(rev, self.up[E], self.down[E])) / np.maximum(length, 30), 0, .1))
        # parallel edges: keep the cheapest
        o = np.lexsort((base, B_, A_)); d = np.r_[True, (np.diff(A_[o]) != 0) | (np.diff(B_[o]) != 0)]
        o = o[d]
        E, rev, A_, B_, length, up, time, size, base = (x[o] for x in (E, rev, A_, B_, length, up, time, size, base))
        ptr = np.searchsorted(A_, np.arange(n + 1)); key = A_.astype(np.int64) * n + B_
        emid_tree = cKDTree(self.mid[E]); mid = self.mid[E]
        ro = np.lexsort((A_, B_)); rptr = np.searchsorted(B_[ro], np.arange(n + 1))   # reversed graph

        def fwd(w, src):
            dist, pred = dijkstra(csr_matrix((w, B_, ptr), (n, n)), indices=src, return_predecessors=True)
            return dist, pred, self._edge_of(key, pred, np.arange(n))
        def bwd(w, dst):
            dist, nxt = dijkstra(csr_matrix((w[ro], A_[ro], rptr), (n, n)), indices=dst, return_predecessors=True)
            return dist, nxt, self._edge_of(key, np.arange(n), nxt)
        def penal(w, path):
            pts = mid[path]
            pts = pts[np.hypot(*(pts - self.nxy[ids[s]]).T) > 150]
            if not len(pts): return w
            hit = np.unique(np.concatenate(emid_tree.query_ball_point(pts, 35)).astype(int))
            w = w.copy(); w[np.r_[hit, path]] *= 6
            return w

        xy = self.nxy[ids]
        ang = np.arctan2(*(xy - xy[s]).T[::-1])
        deg = np.bincount(np.r_[A_, B_], minlength=n)
        want = None if q.terrain == "any" else CLIMB_M_PER_KM[q.mode][q.terrain]
        found = []
        n_dir = 14
        first = rng.uniform(0, 2 * np.pi)
        d0, p0, e0 = fwd(base * rng.uniform(.85, 1.15, len(base)), s)
        s0 = self._along(p0, e0, size, s)
        fav_node = np.zeros(n, bool); fav_node[A_[self.fav[q.mode][E]]] = True
        for j in range(n_dir):
            th = first + 2 * np.pi * j / n_dir
            frac = rng.uniform(.18, .42)
            ok = np.isfinite(d0) & (np.abs(s0 / target - frac) < .05) & (np.abs(np.angle(np.exp(1j * (ang - th)))) < .35) & (deg > 4)
            c = np.flatnonzero(ok)
            if not len(c): continue
            w = np.where(fav_node[c], 6.0, 1) * np.exp(-3 * (d0[c] / np.maximum(s0[c], 1) if q.distance_m else 0 * c))
            a = rng.choice(c, p=w / w.sum())
            leg1 = self._walk_back(p0, e0, a, s)
            jitter = base * rng.uniform(.85, 1.15, len(base))
            w1 = penal(jitter, leg1)
            d1, p1, e1 = fwd(w1, a)
            d2, p2, e2 = bwd(w1, s)
            tot = s0[a] + self._along(p1, e1, size, a) + self._along(p2, e2, size, s)
            ln = length[leg1].sum() + self._along(p1, e1, length, a) + self._along(p2, e2, length, s)
            asc = up[leg1].sum() + self._along(p1, e1, up, a) + self._along(p2, e2, up, s)
            with np.errstate(invalid="ignore"):
                good = np.isfinite(d1) & np.isfinite(d2) & (np.abs(tot / target - 1) < .06) & (deg > 4)
                bs = np.flatnonzero(good)
                if not len(bs): continue
                rough = (base[leg1].sum() + d1[bs] + d2[bs]) / ln[bs]
                if want is not None:
                    r = asc[bs] / ln[bs] * 1000
                    rough = rough + (np.maximum(r - want, 0) if q.terrain == "flat" else np.maximum(want * 1.4 - r, 0)) / want * .8
            # best B points, but spread over the map
            bs = bs[np.argsort(rough)][:400]; picks = []
            for x in bs:
                if all(np.hypot(*(xy[x] - xy[y])) > reach * .04 for y in picks): picks.append(x)
                if len(picks) == 7: break
            for x in picks:
                path = np.r_[leg1, self._walk_back(p1, e1, x, a), self._walk_fwd(p2, e2, x, s)]
                r = self._finish(q, E, rev, path, length, time, target, want)
                if r: found.append(r)
        found.sort(key=lambda r: r["score"])
        out = []
        for r in found:
            if all(self._shared(r, x) < .6 for x in out): out.append(r)
            if len(out) == q.n: break
        for r in out: self._describe(r, q)
        return out

    # ---- helpers ---------------------------------------------------------------------------
    @staticmethod
    def _edge_of(key, a, b):
        """Index of edge a[i] -> b[i] (edges are sorted by a, then b); -1 if there is none."""
        n = len(a)
        ok = (a >= 0) & (b >= 0)
        out = np.full(n, -1)
        out[ok] = np.searchsorted(key, a[ok].astype(np.int64) * n + b[ok])
        return out

    @staticmethod
    def _along(par, edge, val, root):
        """Sum val along the tree path root..node for all nodes, by pointer doubling."""
        acc = np.where(edge >= 0, val[edge], 0.0); p = np.where(par >= 0, par, np.arange(len(par)))
        while True:
            q = p[p]
            if (q == p).all(): break
            acc = acc + acc[p]; p = q
        acc[(p != root)] = np.inf
        return acc

    @staticmethod
    def _walk_back(par, edge, x, root):
        out = []
        while x != root: out.append(edge[x]); x = par[x]
        return np.array(out[::-1], int)

    @staticmethod
    def _walk_fwd(nxt, edge, x, root):
        out = []
        while x != root: out.append(edge[x]); x = nxt[x]
        return np.array(out, int)

    def _finish(self, q, E, rev, path, length, time, target, want):
        st = []                                   # remove dead-end spurs (edge, then the same edge back)
        for p in path.tolist():
            if st and E[st[-1]] == E[p] and rev[st[-1]] != rev[p]: st.pop()
            else: st.append(p)
        if len(st) < 4: return None
        path = np.array(st); L = length[path].sum(); T = time[path].sum()
        err = abs((L if q.distance_m else T) / target - 1)
        if err > .1: return None
        ed, rv = E[path], rev[path]
        prof, line = self._profile(ed, rv)
        n = len(prof); step = L / max(n - 1, 1)
        # Repeated ground: another part of the route within 25 m, not close along the route.
        tr = cKDTree(line); pairs = tr.query_pairs(25, output_type="ndarray")
        far = np.abs(pairs[:, 0] - pairs[:, 1]); far = np.minimum(far, n - far) * step > 250
        rep = np.zeros(n, bool); rep[pairs[far].ravel()] = True
        repeat = rep.mean()
        up = climb(prof, step); rate = up / L * 1000
        turns = self._turns(line)
        feel = (self._feel_cached(q)[ed] * self.length[ed]).sum() / L
        score = 5 * max(err - .01, 0) + 3 * repeat + .8 * feel + (.12 if q.mode == "bike" else .05) * turns / (L / 1000)
        if want is not None:
            score += (max(rate - want, 0) if q.terrain == "flat" else max(want - rate, 0)) / want * 1.2
        return dict(score=score, distance_m=float(L), duration_s=float(T), ascent_m=up, repeat=float(repeat), turns=turns,
                    ed=ed, rv=rv, cells=set(map(tuple, (line // 60).astype(int))), prof=prof)

    def _feel_cached(self, q):
        key = (q.mode, q.unpaved)
        if getattr(self, "_fk", None) != key: self._fk, self._fv = key, self.feel(q)
        return self._fv

    def _profile(self, ed, rv):
        ix = np.concatenate([np.arange(self.hoff[e + 1] - 1, self.hoff[e], -1) if r else np.arange(self.hoff[e], self.hoff[e + 1] - 1)
                             for e, r in zip(ed.tolist(), rv.tolist())])
        h, x = self.h[ix], self.sxy[ix]
        d = np.r_[0, np.cumsum(np.hypot(*np.diff(x, axis=0).T))]        # even 20 m spacing
        t = np.linspace(0, d[-1], max(int(d[-1] / 20), 4))
        return np.interp(t, d, h), np.c_[np.interp(t, d, x[:, 0]), np.interp(t, d, x[:, 1])]

    @staticmethod
    def _turns(line):
        """Sharp corners: heading changes by more than 50 degrees within ~80 m."""
        v = line[2:] - line[:-2]; a = np.arctan2(v[:, 1], v[:, 0])
        sharp = np.abs(np.angle(np.exp(1j * (a[2:] - a[:-2])))) > np.radians(50)
        return int((np.diff(sharp.astype(int)) == 1).sum())

    @staticmethod
    def _shared(a, b):
        return len(a["cells"] & b["cells"]) / min(len(a["cells"]), len(b["cells"]))

    def _describe(self, r, q):
        ed, rv = r.pop("ed"), r.pop("rv"); r.pop("cells"); prof = r.pop("prof")
        line = []
        for e, b in zip(ed, rv):
            p = self.pts[self.poff[e]:self.poff[e + 1]]
            line.append((p[::-1] if b else p)[:-1])
        line = np.vstack(line + [line[0][:1]])
        d = np.r_[0, np.cumsum(np.hypot(np.diff(line[:, 0]) * MX, np.diff(line[:, 1]) * MY))]
        sm = gaussian_filter1d(prof, 1.5, mode="nearest"); pd = np.linspace(0, d[-1], len(sm))
        r["coords"] = np.c_[np.round(line[:, ::-1], 6), np.round(np.interp(d, pd, sm), 1)].tolist()   # lat, lon, height
        keep = np.linspace(0, len(sm) - 1, min(len(sm), 300)).astype(int)
        r["profile"] = np.c_[np.round(pd[keep]), np.round(sm[keep], 1)].tolist()
        by = {}
        for e in ed:
            nm = self.names[self.name[e]]
            if nm: by[nm] = by.get(nm, 0) + float(self.length[e])
        r["roads"] = [[k, round(v)] for k, v in sorted(by.items(), key=lambda x: -x[1])[:8]]
        r["unpaved_m"] = float(self.length[ed][self.unpaved[ed]].sum())
        r["score"] = round(float(r["score"]), 3)
