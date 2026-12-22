"""Turn the downloaded roads + heights into one compact routing graph: web/graph.bin."""
import numpy as np
import pyarrow.parquet as pq
import shapely
from scipy.ndimage import gaussian_filter, map_coordinates
from scipy.sparse import coo_matrix
from scipy.sparse.csgraph import connected_components
from .area import CLASSES, DATA, GRAPH, MX, MY, write

CID = {c: i for i, c in enumerate(CLASSES)}
SKIP_SUB = {"driveway", "parking_aisle", "drive_through"}
BIKE_DEFAULT = {"cycleway", "track", "living_street", "residential", "unclassified", "tertiary", "secondary",
                "primary", "trunk", "service"}
UNPAVED = {"unpaved", "gravel", "dirt", "ground", "grass", "sand"}
STEP = 20.0  # metres between height samples



def covers(rule, at):
    b = rule.get("between")
    return not b or (b[0] or 0) <= at <= (b[1] if b[1] is not None else 1)


def access(rules, cls, at):
    """-> (foot_fwd, foot_back, bike_fwd, bike_back)."""
    out = []
    for mode in ("foot", "bicycle"):
        ok = (cls != "trunk") if mode == "foot" else (cls in BIKE_DEFAULT)
        fwd = back = True
        general, specific = None, None
        for r in rules:
            if not covers(r, at): continue
            w = r["when"] or {}
            modes = w.get("mode")
            if modes and mode not in modes or w.get("during") or w.get("vehicle"): continue
            allow = r["access_type"] != "denied"
            if w.get("heading"):
                if mode == "foot" and not modes: continue  # one-way for vehicles only
                if w["heading"] == "backward": back = allow
                else: fwd = allow
                continue
            limited = "as_private" in (w.get("recognized") or []) or "at_destination" in (w.get("using") or [])
            val = allow and not limited
            if modes: specific = val
            else: general = val if general is None else general and val
        # A general "yes" does not make a footpath a bike path; only a bike-specific "yes" does.
        if general is False: ok = False
        if specific is not None: ok = specific
        out += [ok and fwd, ok and back]
    return out


def main():
    seg = pq.read_table(DATA / "segment.parquet", columns=[
        "names", "subtype", "class", "subclass", "connectors", "road_surface", "road_flags",
        "access_restrictions", "speed_limits", "geometry"])
    con = pq.read_table(DATA / "connector.parquet", columns=["id", "geometry"])
    cpos = {i: k for k, i in enumerate(con["id"].to_pylist())}
    cxy = shapely.get_coordinates(shapely.from_wkb(con["geometry"].to_numpy(zero_copy_only=False)))
    geoms = shapely.from_wkb(seg["geometry"].to_numpy(zero_copy_only=False))
    names, nid = [""], {"": 0}
    U, V, CL, NM, UNP, MPH, BR = [], [], [], [], [], [], []
    ACC, G, FREEWAY = [], [], []
    for r, g in zip(seg.drop(["geometry"]).to_pylist(), geoms):
        if r["subtype"] != "road": continue
        cls, sub = r["class"], r["subclass"]
        if cls == "motorway" and sub != "link":     # drawn on the map for orientation, never routed
            FREEWAY.append(np.round(shapely.get_coordinates(g.simplify(.0001)), 5).tolist())
        if sub in SKIP_SUB: continue
        if sub in ("sidewalk", "crosswalk"): cls = sub
        if cls not in CID: continue
        cs = sorted(((c["at"], c["connector_id"]) for c in r["connectors"] or []))
        if len(cs) < 2: continue
        xy = shapely.get_coordinates(g)
        d = np.hypot(np.diff(xy[:, 0]) * MX, np.diff(xy[:, 1]) * MY)
        cum = np.r_[0, np.cumsum(d)]
        total = cum[-1]
        nm = (r["names"] or {}).get("primary") or ""
        if nm not in nid: nid[nm] = len(names); names.append(nm)
        rules = r["access_restrictions"] or []
        for (a, ca), (b, cb) in zip(cs, cs[1:]):
            if b <= a or ca not in cpos or cb not in cpos: continue
            mid = (a + b) / 2
            acc = access(rules, cls, mid)
            if not any(acc): continue
            s0, s1 = a * total, b * total
            inner = (cum > s0 + .05) & (cum < s1 - .05)
            pts = np.vstack([cxy[cpos[ca]], xy[inner], cxy[cpos[cb]]])
            U.append(cpos[ca]); V.append(cpos[cb]); CL.append(CID[cls]); NM.append(nid[nm]); ACC.append(acc); G.append(pts)
            UNP.append(any(s["value"] in UNPAVED and covers(s, mid) for s in r["road_surface"] or [])
                       or (cls in ("path", "track", "bridleway") and not any(s["value"] and covers(s, mid) for s in r["road_surface"] or [])))
            mph = [s["max_speed"]["value"] * (0.621 if s["max_speed"]["unit"] == "km/h" else 1)
                   for s in r["speed_limits"] or [] if s["max_speed"] and covers(s, mid)]
            MPH.append(max(mph, default=0))
            BR.append(any(covers(f, mid) and {"is_bridge", "is_tunnel"} & set(f["values"] or []) for f in r["road_flags"] or []))
    U, V, ACC = np.array(U), np.array(V), np.array(ACC, bool)

    # Keep only what each mode can both reach and leave (largest strongly connected part).
    n = len(cxy)
    for k in (0, 2):
        f, b = ACC[:, k], ACC[:, k + 1]
        u, v = np.r_[U[f], V[b]], np.r_[V[f], U[b]]
        _, lab = connected_components(coo_matrix((np.ones(len(u)), (u, v)), shape=(n, n)).tocsr(), connection="strong")
        big = np.bincount(lab).argmax()
        ACC[~((lab[U] == big) & (lab[V] == big)), k:k + 2] = False
    keep = np.flatnonzero(ACC.any(1) & (U != V))
    used, inv = np.unique(np.r_[U[keep], V[keep]], return_inverse=True)
    G = [G[i] for i in keep]
    m = len(keep)

    # Resample every edge at ~20 m and read heights.
    npt = np.array([len(g) for g in G]); goff = np.r_[0, np.cumsum(npt)]
    P = np.vstack(G)
    L = np.empty(m); S, soff = [], [0]
    for i, g in enumerate(G):
        c = np.r_[0, np.cumsum(np.hypot(np.diff(g[:, 0]) * MX, np.diff(g[:, 1]) * MY))]
        L[i] = c[-1]
        t = np.linspace(0, c[-1], max(2, int(round(c[-1] / STEP)) + 1))
        S.append(np.c_[np.interp(t, c, g[:, 0]), np.interp(t, c, g[:, 1])]); soff.append(soff[-1] + len(t))
    S = np.vstack(S); soff = np.array(soff)
    dem = np.load(DATA / "dem.npz"); grid = gaussian_filter(dem["grid"], 1.5)
    k = 256 * 2 ** int(dem["z"])
    px = (S[:, 0] + 180) / 360 * k - 256 * int(dem["x0"]) - .5
    py = (1 - np.arcsinh(np.tan(np.radians(S[:, 1]))) / np.pi) / 2 * k - 256 * int(dem["y0"]) - .5
    H = map_coordinates(grid, [py, px], order=1, mode="nearest")
    for i in np.flatnonzero(np.array(BR)[keep]):  # the ground under a bridge is not the road
        a, b = soff[i], soff[i + 1]; H[a:b] = np.linspace(H[a], H[b - 1], b - a)

    # Compact form: positions in millionths of a degree, heights in decimetres.
    node = np.round(cxy[used] * 1e6).astype(np.int32)
    first = goff[:-1]
    Q = np.round(P * 1e6).astype(np.int32); Q[first] = node[inv[:m]]; Q[goff[1:] - 1] = node[inv[m:]]
    dq = np.zeros_like(Q); dq[1:] = np.diff(Q, axis=0); dq[first] = 0
    assert np.abs(dq).max() < 32767 and len(names) < 65536 and npt.max() < 65536
    A = ACC[keep]
    write(dict(node=node.ravel(), u=inv[:m].astype(np.int32), v=inv[m:].astype(np.int32), length=L.astype(np.float32),
               dq=dq.astype(np.int16).ravel(), h=np.round(H * 10).astype(np.int16), name=np.array(NM)[keep].astype(np.uint16),
               npt=npt.astype(np.uint16), nh=np.diff(soff).astype(np.uint16), cls=np.array(CL, np.uint8)[keep],
               mph=np.array(MPH)[keep].astype(np.uint8),
               flags=(A[:, 0] + 2 * A[:, 1] + 4 * A[:, 2] + 8 * A[:, 3] + 16 * np.array(UNP)[keep]).astype(np.uint8)),
          dict(names=names, freeway=FREEWAY, classes=CLASSES))
    print(f"{len(used)} nodes, {m} edges; run {L[ACC[keep][:, :2].any(1)].sum()/1000:.0f} km, bike {L[ACC[keep][:, 2:].any(1)].sum()/1000:.0f} km; {GRAPH.stat().st_size/1e6:.1f} MB")


if __name__ == "__main__":
    main()
