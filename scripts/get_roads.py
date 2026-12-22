"""Download road/trail segments and connectors for the area (Overture Maps, derived from OpenStreetMap).

Reads the public S3 bucket over plain HTTPS. It uses the parquet row-group
statistics to fetch only the row groups that touch the bounding box.
"""
import io, os, re, sys, urllib.request, urllib.parse
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import pyarrow as pa, pyarrow.compute as pc, pyarrow.parquet as pq

BUCKET = "https://overturemaps-us-west-2.s3.amazonaws.com/"
RELEASE = os.environ.get("RELEASE", "2026-12-16.0")
W, S, E, N = map(float, os.environ.get("BBOX", "-122.50,37.18,-121.95,37.60").split(","))
OUT = Path(__file__).resolve().parent.parent / "data"


def get(url, rng=None, tries=4):
    for i in range(tries):
        try:
            req = urllib.request.Request(url, headers={"Range": f"bytes={rng[0]}-{rng[1]}"} if rng else {})
            with urllib.request.urlopen(req, timeout=120) as r:
                return r.read()
        except OSError:
            if i == tries - 1:
                raise


class HttpFile(io.RawIOBase):
    def __init__(self, url, size):
        self.url, self.size, self.pos = url, size, 0
    def readable(self): return True
    def seekable(self): return True
    def tell(self): return self.pos
    def seek(self, o, w=0):
        self.pos = o + (0, self.pos, self.size)[w]
        return self.pos
    def read(self, n=-1):
        n = self.size - self.pos if n is None or n < 0 else min(n, self.size - self.pos)
        if n <= 0: return b""
        b = get(self.url, (self.pos, self.pos + n - 1))
        self.pos += len(b)
        return b


def listing(prefix):
    x = get(BUCKET + "?list-type=2&prefix=" + urllib.parse.quote(prefix, safe="")).decode()
    return [(k, int(s)) for k, s in re.findall(r"<Key>(.*?)</Key>.*?<Size>(\d+)</Size>", x)]


def one(item):
    key, size = item
    f = pq.ParquetFile(HttpFile(BUCKET + urllib.parse.quote(key), size), pre_buffer=True)
    md = f.metadata
    if not md.num_row_groups: return None
    ix = {md.row_group(0).column(i).path_in_schema: i for i in range(md.num_columns)}
    keep = []
    for g in range(md.num_row_groups):
        s = lambda c: md.row_group(g).column(ix["bbox." + c]).statistics
        if s("xmin").min <= E and s("xmax").max >= W and s("ymin").min <= N and s("ymax").max >= S:
            keep.append(g)
    if not keep: return None
    t = f.read_row_groups(keep)
    b = lambda c: pc.struct_field(t["bbox"], c)
    m = pc.and_(pc.and_(pc.less_equal(b("xmin"), E), pc.greater_equal(b("xmax"), W)),
                pc.and_(pc.less_equal(b("ymin"), N), pc.greater_equal(b("ymax"), S)))
    return t.filter(m)


OUT.mkdir(exist_ok=True)
for typ in ("segment", "connector"):
    files = listing(f"release/{RELEASE}/theme=transportation/type={typ}/")
    if not files: sys.exit(f"No files for release {RELEASE}. See {BUCKET}?list-type=2&prefix=release/&delimiter=/")
    with ThreadPoolExecutor(12) as ex:
        t = pa.concat_tables([x for x in ex.map(one, files) if x is not None and x.num_rows])
    pq.write_table(t, OUT / f"{typ}.parquet")
    print(typ, len(files), "files scanned,", t.num_rows, "rows kept", flush=True)
