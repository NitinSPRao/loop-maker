"""Draw web/terrain.jpg: shaded relief for the map background. Prints its corners for web/app.js."""
import json, math
import numpy as np
from PIL import Image
from scipy.ndimage import gaussian_filter, label
from loopmaker.area import DATA, ROOT
d = np.load(DATA / "dem.npz"); g, z, x0, y0 = d["grid"], int(d["z"]), int(d["x0"]), int(d["y0"])
g = g[:g.shape[0] // 3 * 3, :g.shape[1] // 3 * 3]
s = g.reshape(g.shape[0] // 3, 3, g.shape[1] // 3, 3).mean((1, 3))
gy, gx = np.gradient(gaussian_filter(s, .8), 22.8)
nz = 1 / np.sqrt(1 + (2.2 * gx) ** 2 + (2.2 * gy) ** 2)
light = np.clip((2.2 * gx * .5 + 2.2 * gy * .5) * nz * 1 + nz * .707, 0, 1) / .707
stops = [-1, 5, 60, 250, 600, 1000]
cols = np.array([[240, 238, 230], [238, 237, 226], [226, 231, 208], [201, 217, 178], [178, 200, 160], [205, 205, 185]], float)
c = np.stack([np.interp(s, stops, cols[:, i]) for i in range(3)], -1) * np.clip(.35 + .65 * light, .62, 1.08)[..., None]
sea = gaussian_filter((s <= .6).astype(float), 1) > .5
lab, _ = label(~sea); sea |= lab != np.bincount(lab[~sea]).argmax()   # data errors look like small islands
c[sea] = [176, 208, 222]
Image.fromarray(np.clip(c, 0, 255).astype(np.uint8)).save(ROOT / "web" / "terrain.jpg", quality=80)
n = 256 * 2 ** z
lon = lambda px: px / n * 360 - 180
lat = lambda py: math.degrees(math.atan(math.sinh(math.pi * (1 - 2 * py / n))))
print(s.shape, json.dumps([[lat(y0 * 256 + g.shape[0]), lon(x0 * 256)], [lat(y0 * 256), lon(x0 * 256 + g.shape[1])]]))
