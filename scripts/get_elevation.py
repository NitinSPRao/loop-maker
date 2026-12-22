"""Download elevation tiles (Terrarium PNG, zoom 14, ~7.6 m/pixel) and save one height grid."""
import io, math, os, urllib.request
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import numpy as np
from PIL import Image

Z = 14
W, S, E, N = map(float, os.environ.get("BBOX", "-122.50,37.18,-121.95,37.60").split(","))
OUT = Path(__file__).resolve().parent.parent / "data"


def tile(lon, lat):
    n = 2 ** Z
    return (int((lon + 180) / 360 * n),
            int((1 - math.asinh(math.tan(math.radians(lat))) / math.pi) / 2 * n))


# One spare tile on each side, because long roads can cross the box edge.
x0, y0 = (v - 1 for v in tile(W, N))
x1, y1 = (v + 1 for v in tile(E, S))


def one(xy):
    x, y = xy
    for i in range(5):
        try:
            with urllib.request.urlopen(f"https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{Z}/{x}/{y}.png", timeout=60) as r:
                a = np.asarray(Image.open(io.BytesIO(r.read())).convert("RGB"), dtype=np.float32)
            return x, y, a[..., 0] * 256 + a[..., 1] + a[..., 2] / 256 - 32768
        except OSError:
            if i == 4: raise


grid = np.full(((y1 - y0 + 1) * 256, (x1 - x0 + 1) * 256), np.nan, dtype=np.float32)
todo = [(x, y) for x in range(x0, x1 + 1) for y in range(y0, y1 + 1)]
with ThreadPoolExecutor(24) as ex:
    for x, y, a in ex.map(one, todo):
        r, c = (y - y0) * 256, (x - x0) * 256
        grid[r:r + 256, c:c + 256] = a
bad = grid < -15  # holes in the source data, all at or near sea level
print(int(bad.sum()), "bad pixels set to 0 m")
grid[bad] = 0
np.savez(OUT / "dem.npz", grid=grid, z=Z, x0=x0, y0=y0)
print(len(todo), "tiles; height range", grid.min(), "to", grid.max(), "m")
