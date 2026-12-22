"""Shared constants, and the reader/writer for web/graph.bin (used by Python and by the web page)."""
import json, math
from pathlib import Path
import numpy as np

ROOT = Path(__file__).resolve().parent.parent
DATA, GRAPH = ROOT / "data", ROOT / "web" / "graph.bin"
CLASSES = ["cycleway", "path", "track", "footway", "sidewalk", "crosswalk", "pedestrian", "bridleway", "steps",
           "living_street", "residential", "unclassified", "tertiary", "secondary", "primary", "trunk", "service"]
LON0, LAT0 = -122.2, 37.4                       # local metres are measured from here
MX, MY = 111320 * math.cos(math.radians(LAT0)), 110990.0


def write(arrays, extra):
    head, blobs, off = {}, [], 0
    for k, a in arrays.items():
        b = np.ascontiguousarray(a).tobytes(); b += bytes(-len(b) % 8)
        head[k] = [a.dtype.name, a.size, off]; blobs.append(b); off += len(b)
    h = json.dumps(dict(arrays=head, **extra), separators=(",", ":"), ensure_ascii=False).encode()
    h += b" " * (-(len(h) + 4) % 8)
    GRAPH.write_bytes(np.uint32(len(h)).tobytes() + h + b"".join(blobs))


def read(path=GRAPH):
    buf = Path(path).read_bytes()
    n = int(np.frombuffer(buf, np.uint32, 1)[0]); head = json.loads(buf[4:4 + n])
    return head, {k: np.frombuffer(buf, t, c, 4 + n + o) for k, (t, c, o) in head["arrays"].items()}
