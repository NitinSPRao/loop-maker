// Quick look at workout routes: node scripts/try_hills.js
const fs = require("fs"), { Engine } = require("../web/engine.js"), b = fs.readFileSync("web/graph.bin"), e = new Engine(b.buffer.slice(b.byteOffset, b.byteOffset + b.length), JSON.parse(fs.readFileSync("web/favourites.json")));
const plan = (w, n, on, off, c, watts) => [{ kind: "warm", time: w * 60 }, ...Array.from({ length: n * 2 - 1 }, (_, i) => i % 2 ? { kind: "rest", time: off * 60 } : { kind: "work", time: on * 60, watts }), { kind: "cool", time: c * 60 }];
const ST = { lat: 37.4289, lon: -122.1696 }, WS = { lat: 37.4299, lon: -122.2539 }, m = s => (s / 60).toFixed(1);
for (const [nm, q, p] of [["bike 5x5/5 from Stanford", ST, plan(25, 5, 5, 5, 25, 260)], ["bike 3x12/6 Woodside", WS, plan(15, 3, 12, 6, 15, 240)], ["bike 8x1/2", ST, plan(20, 8, 1, 2, 20, 340)], ["run 6x3/3 Stanford", { ...ST, mode: "run" }, plan(15, 6, 3, 3, 15)]]) {
  const t = Date.now(), r = e.hills(q, p); console.log(`\n${nm} (${Date.now() - t} ms)`);
  for (const x of r) console.log(`  ${x.climb.name} ${(x.climb.length / 1609).toFixed(2)} mi ${(x.climb.grade * 100).toFixed(1)}% ${x.climb.partial ? "partial" : "full"} | total ${(x.distance / 1609).toFixed(1)} mi ${m(x.duration)} min ${(x.ascent * 3.28).toFixed(0)} ft | ` + x.phases.map(f => f.kind[0] + m(f.time) + (f.spin > 5 ? "(" + m(f.spin) + " spin)" : "")).join(" "));
  const l = Date.now(), o = e.workoutLoop({ mode: "bike", power: 180, mass: 82, pace: 330, ...q }, p, () => {}); console.log(`  loops (${Date.now() - l} ms): ` + o.map(x => `${(x.distance / 1609).toFixed(1)} mi, efforts downhill ${(x.downhill * 100).toFixed(0)}%`).join("; "));
}
