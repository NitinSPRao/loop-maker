"""The Python and JavaScript engines must measure the same route the same way."""
import json, subprocess
import numpy as np
from loopmaker.area import ROOT
from loopmaker.router import Request, Router

JS = """const fs=require('fs'),{Engine}=require('./web/engine.js'),b=fs.readFileSync('web/graph.bin'),e=new Engine(b.buffer.slice(b.byteOffset,b.byteOffset+b.length),JSON.parse(fs.readFileSync('web/favourites.json')));
const o=[];for(const m of ['bike','run'])for(const l of e.loops({lat:37.4289,lon:-122.1696,mode:m,distance:m=='bike'?48280:9656}))o.push({m,ed:l.edges,rv:l.reversed,d:l.distance,t:l.duration,a:l.ascent,s:l.score});console.log(JSON.stringify(o))"""


def test_same_measurements():
    r = Router()
    routes = json.loads(subprocess.run(["node", "-e", JS], cwd=ROOT, capture_output=True, text=True, check=True).stdout)
    assert len(routes) >= 6
    for x in routes:
        q = Request(37.4289, -122.1696, x["m"], distance_m=x["d"])
        ed, rv = np.array(x["ed"]), np.array(x["rv"], bool)
        t = np.where(rv, r.edge_time(q, True)[ed], r.edge_time(q, False)[ed])
        out = r._finish(q, ed, rv, np.arange(len(ed)), r.length[ed].astype(float), t, x["d"], None)
        assert abs(out["distance_m"] / x["d"] - 1) < 1e-3 and abs(out["duration_s"] / x["t"] - 1) < .005
        assert abs(out["ascent_m"] - x["a"]) < max(6, .02 * x["a"])
