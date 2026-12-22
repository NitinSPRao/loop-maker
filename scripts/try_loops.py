"""Print loops for a set of typical requests (a quick look at quality and speed)."""
import time
from loopmaker.router import Request, Router
r = Router()
ST = dict(lat=37.4275, lon=-122.1697); WS = dict(lat=37.4299, lon=-122.2539); LAH = dict(lat=37.3797, lon=-122.1375)
MI = 1609.34
for nm, q in [
    ("Stanford ride 30mi any", Request(**ST, distance_m=30 * MI)),
    ("Stanford ride 30mi hilly", Request(**ST, distance_m=30 * MI, terrain="hilly")),
    ("Stanford ride 25mi flat", Request(**ST, distance_m=25 * MI, terrain="flat")),
    ("Woodside ride 2h hilly", Request(**WS, duration_s=7200, terrain="hilly")),
    ("Woodside ride 60mi any", Request(**WS, distance_m=60 * MI)),
    ("Stanford run 6mi flat", Request(**ST, mode="run", distance_m=6 * MI, terrain="flat")),
    ("Los Altos Hills run 8mi hilly", Request(**LAH, mode="run", distance_m=8 * MI, terrain="hilly")),
    ("Stanford run 60min any", Request(**ST, mode="run", duration_s=3600)),
]:
    t = time.time(); out = r.loops(q); print(f"\n== {nm}  ({time.time()-t:.1f}s)")
    for x in out:
        print(f"  {x['distance_m']/MI:5.1f} mi {x['ascent_m']*3.281:5.0f} ft {x['duration_s']/60:4.0f} min turns {x["turns"]} repeat {x['repeat']:.0%} unpaved {x['unpaved_m']/MI:.1f} score {x['score']}: "
              + ", ".join(f"{a} {b/MI:.1f}" for a, b in x["roads"][:7]))
