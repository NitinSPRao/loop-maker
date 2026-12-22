# Loop maker
Makes running and cycling loops on the San Francisco Peninsula from a distance, a time, or a workout file (.fit / .zwo).

- `web/` – the tool. All routing runs in the browser (`engine.js`), workout files are read by `workout.js`. `favourites.json` lists the roads it prefers.
- `loopmaker/` – Python: `build.py` makes `web/graph.bin`; `router.py` is the reference engine.
- `scripts/` – downloads and quick looks.

Rebuild the map: `uv venv .venv && uv pip install --python .venv numpy scipy pillow pyarrow shapely pytest`, then with `.venv/bin/python`
`scripts/get_roads.py`, `scripts/get_elevation.py`, `-m loopmaker.build`, `scripts/make_terrain.py` (set `PYTHONPATH=.`). Use `BBOX=west,south,east,north` for another area
(then also change the corners in `web/app.js` and the origin in `area.py` and `engine.js`).

Prefer your own roads (optional): save activity pages from Strava (JSON with `reduced_polyline`) in `private/` and run
`PYTHONPATH=. .venv/bin/python scripts/learn_roads.py private/*.txt`. This writes `web/mine.json`. Both are personal and ignored by git.

Run locally: `python3 -m http.server -d web 8000`. Test: `node --test tests/engine.test.js` and `PYTHONPATH=. .venv/bin/python -m pytest tests`.

Roads © OpenStreetMap contributors (ODbL), via Overture Maps. Heights: Terrain Tiles on AWS.
