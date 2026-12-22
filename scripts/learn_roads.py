"""Learn which roads you use: match activity tracks to the road graph and count activities per edge.

Usage: learn_roads.py private/*.txt   (JSON pages from Strava, each with "activities" and "reduced_polyline")
Writes web/mine.json. That file is personal: .gitignore keeps it and private/ out of the repository.
"""
import json, sys
from collections import Counter
import numpy as np
from scipy.sparse import csr_matrix
from scipy.sparse.csgraph import dijkstra
from scipy.spatial import cKDTree
from loopmaker.area import GRAPH, LAT0, LON0, MX, MY
from loopmaker.router import Router

RIDE, RUN = {"Ride", "GravelRide", "EBikeRide", "MountainBikeRide"}, {"Run", "TrailRun"}
TRIM = 400      # metres at each end that are not learned, so that the file does not point at your door
NEAR = 60       # metres; the tracks are simplified, so they cut corners


def decode(s):
    out, i, v = [], 0, [0, 0]
    while i < len(s):
        for k in (0, 1):
            sh = r = 0
            while True:
                b = ord(s[i]) - 63; i += 1; r |= (b & 31) << sh; sh += 5
                if b < 32: break
            v[k] += ~(r >> 1) if r & 1 else r >> 1
        out.append((v[1] / 1e5, v[0] / 1e5))
    return np.array(out)


def main(files):
    r = Router()
    acts = {a["id"]: a for f in files for a in json.load(open(f))["activities"]}
    eid = np.repeat(np.arange(len(r.u)), np.diff(r.hoff)); tree = cKDTree(r.sxy)
    count = {"bike": np.zeros(len(r.u), int), "run": np.zeros(len(r.u), int)}; used = Counter(); matched = total = 0.0
    for a in acts.values():
        mode = "bike" if a["sport_type"] in RIDE else "run" if a["sport_type"] in RUN else None
        if not mode or not a.get("reduced_polyline"): used["skipped " + a["sport_type"]] += 1; continue
        p = (decode(a["reduced_polyline"]) - [LON0, LAT0]) * [MX, MY]
        d = np.r_[0, np.cumsum(np.hypot(*np.diff(p, axis=0).T))]
        if d[-1] < 3 * TRIM: used["too short"] += 1; continue
        t = np.arange(TRIM, d[-1] - TRIM, 15.0); q = np.c_[np.interp(t, d, p[:, 0]), np.interp(t, d, p[:, 1])]
        # edges beside the track, with a cost that grows with distance from it
        near = np.unique(np.concatenate(tree.query_ball_point(q, NEAR)).astype(int))
        if not len(near): used["outside map"] += 1; continue
        off = cKDTree(q).query(r.sxy[near])[0]
        e, first = np.unique(eid[near], return_index=True); mean = np.add.reduceat(off, first) / np.diff(np.r_[first, len(near)])
        whole = np.diff(np.r_[first, len(near)]) == np.diff(r.hoff)[e]          # all of the edge is near the track
        k = 0 if mode == "run" else 2
        ok = whole & r.acc[e, k:k + 2].any(1); e, mean = e[ok], mean[ok]
        if len(e) < 3: used["outside map"] += 1; continue
        ids, inv = np.unique(np.r_[r.u[e], r.v[e]], return_inverse=True); n, m = len(ids), len(e)
        cost = np.maximum(r.length[e], .1) * (1 + (mean / 12) ** 2)
        cost = np.r_[np.where(r.acc[e, k], cost, cost * 3), np.where(r.acc[e, k + 1], cost, cost * 3)]
        A, B, E = np.r_[inv[:m], inv[m:]], np.r_[inv[m:], inv[:m]], np.r_[e, e]
        o = np.lexsort((cost, B, A)); o = o[np.r_[True, (np.diff(A[o]) != 0) | (np.diff(B[o]) != 0)]]; A, B, E, cost = A[o], B[o], E[o], cost[o]
        G = csr_matrix((cost, (A, B)), (n, n)); key = A.astype(np.int64) * n + B
        gap, stop = cKDTree(r.nxy[ids]).query(q)
        # stops: the best-fitting node in each ~300 m of track
        st = [w[np.argmin(gap[w])] for w in np.array_split(np.arange(len(q)), max(2, len(q) // 20))]; st = [s for s in st if gap[s] < 25]
        found = []
        for s0, s1 in zip(st, st[1:]):
            x, y, along = stop[s0], stop[s1], t[s1] - t[s0]
            if x == y: continue
            dist, pred = dijkstra(G, indices=x, return_predecessors=True, limit=along * 12 + 400)
            if not np.isfinite(dist[y]): continue
            leg = []
            while y != x: leg.append(E[np.searchsorted(key, int(pred[y]) * n + y)]); y = pred[y]
            if r.length[leg].sum() < along * 1.4 + 80: found.append(leg); matched += along
        total += t[-1] - t[0]; used[mode] += 1
        if found: count[mode][np.unique(np.concatenate(found))] += 1
    out = {m: {str(i): int(c[i]) for i in np.flatnonzero(c)} for m, c in count.items()}
    (GRAPH.parent / "mine.json").write_text(json.dumps(out, separators=(",", ":")))
    print(dict(used), f"| matched {matched / 1000:.0f} of {total / 1000:.0f} km")
    for m, c in count.items():
        by, km = {}, {}
        for i in np.flatnonzero(c):
            nm = r.names[r.name[i]]; by[nm] = by.get(nm, 0) + c[i] * r.length[i]; km[nm] = km.get(nm, 0) + r.length[i]
        print(m, f"{r.length[c > 0].sum() / 1000:.0f} km of different roads, most used {c.max()} times:", ", ".join(f"{k} {v / 1000:.0f} km" for k, v in sorted(by.items(), key=lambda x: -x[1])[:16] if k))


if __name__ == "__main__":
    main(sys.argv[1:])
