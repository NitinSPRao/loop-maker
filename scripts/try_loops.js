// Quick look at the browser engine: node scripts/try_loops.js
const fs = require("fs"), { Engine } = require("../web/engine.js"), b = fs.readFileSync("web/graph.bin");
let t = Date.now(); const e = new Engine(b.buffer.slice(b.byteOffset, b.byteOffset + b.length), JSON.parse(fs.readFileSync("web/favourites.json"))); console.log("load", Date.now() - t, "ms");
const MI = 1609.34, ST = { lat: 37.4275, lon: -122.1697 }, WS = { lat: 37.4299, lon: -122.2539 }, LAH = { lat: 37.3797, lon: -122.1375 };
for (const [nm, q] of [["Stanford ride 30 any", { ...ST, distance: 30 * MI }], ["Stanford ride 30 hilly", { ...ST, distance: 30 * MI, terrain: "hilly" }], ["Stanford ride 25 flat", { ...ST, distance: 25 * MI, terrain: "flat" }],
  ["Woodside ride 2h hilly", { ...WS, duration: 7200, terrain: "hilly" }], ["Woodside ride 60", { ...WS, distance: 60 * MI }], ["Stanford run 6 flat", { ...ST, mode: "run", distance: 6 * MI, terrain: "flat" }],
  ["LAH run 8 hilly", { ...LAH, mode: "run", distance: 8 * MI, terrain: "hilly" }], ["Stanford run 60min", { ...ST, mode: "run", duration: 3600 }]]) {
  t = Date.now(); const out = e.loops(q); console.log(`\n== ${nm} (${Date.now() - t} ms)`);
  for (const x of out) console.log(`  ${(x.distance / MI).toFixed(1)} mi ${(x.ascent * 3.281).toFixed(0)} ft ${(x.duration / 60).toFixed(0)} min repeat ${(x.repeat * 100).toFixed(0)}% score ${x.score.toFixed(3)}: ` + x.roads.map(([a, b]) => a + " " + (b / MI).toFixed(1)).join(", "));
}
