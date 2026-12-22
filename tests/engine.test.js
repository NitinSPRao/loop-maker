// node --test tests/
const test = require("node:test"), A = require("node:assert"), fs = require("fs"), { Engine } = require("../web/engine.js"), { parseFit, planBlocks } = require("../web/workout.js");
const b = fs.readFileSync(__dirname + "/../web/graph.bin"), e = new Engine(b.buffer.slice(b.byteOffset, b.byteOffset + b.length), JSON.parse(fs.readFileSync(__dirname + "/../web/favourites.json")));
const ST = { lat: 37.4289, lon: -122.1696 }, dist = (p, q) => Math.hypot((p[0] - q[0]) * 110990, (p[1] - q[1]) * 88434);
function sound(l, eng = e) {             // the line has no jumps, and it comes back to the start
  A.ok(dist(l.coords[0], l.coords.at(-1)) < 2, "closed"); let d = 0;
  for (let i = 1; i < l.coords.length; i++) { const s = dist(l.coords[i - 1], l.coords[i]); A.ok(s < 60, "gap of " + s); d += s; } A.ok(Math.abs(d / l.distance - 1) < .01, "length");
}
for (const q of [{ distance: 48280 }, { distance: 40000, terrain: "flat" }, { duration: 7200, terrain: "hilly" }, { mode: "run", distance: 9656 }, { mode: "run", duration: 3600, terrain: "hilly" }]) test("loops " + JSON.stringify(q), () => {
  const r = e.loops({ ...ST, ...q }); A.ok(r.length >= 3);
  const bit = q.mode === "run" ? [1, 2] : [4, 8], g = e.g;
  for (const l of r) {
    sound(l); A.ok(Math.abs((q.distance ? l.distance / q.distance : l.duration / q.duration) - 1) < .1); A.ok(l.repeat < .2);
    let at = null; l.edges.forEach((x, i) => { const v = l.reversed[i]; A.ok(g.flags[x] & bit[v], "legal direction"); const a = v ? g.v[x] : g.u[x]; if (at !== null) A.equal(a, at); at = v ? g.u[x] : g.v[x]; });
  }
});
test("flat is flatter than hilly", () => { const f = t => { const r = e.loops({ ...ST, distance: 40000, terrain: t }); return r.reduce((a, l) => a + l.ascent / l.distance, 0) / r.length; }; A.ok(f("flat") * 2 < f("hilly")); });
test("a start outside the map is refused", () => A.throws(() => e.loops({ lat: 37.0, lon: -123, distance: 20000 }), /too far/));

function fit(steps, sport = 2) {         // write a small real FIT file
  const o = [], u8 = x => o.push(x & 255), u16 = x => { u8(x); u8(x >> 8); }, u32 = x => { u16(x); u16(x >>> 16); };
  const def = (l, num, f) => { u8(0x40 | l); u8(0); u8(0); u16(num); u8(f.length); f.forEach(k => k.forEach(u8)); };
  def(0, 0, [[0, 1, 0]]); u8(0); u8(5); def(1, 26, [[4, 1, 0], [6, 2, 0x84], [8, 8, 7]]); u8(1); u8(sport); u16(steps.length); [..."Hills\0\0\0"].forEach(c => u8(c.charCodeAt(0)));
  def(2, 27, [[254, 2, 0x84], [1, 1, 0], [2, 4, 0x86], [3, 1, 0], [4, 4, 0x86], [5, 4, 0x86], [6, 4, 0x86], [7, 1, 0]]);
  steps.forEach((s, i) => { u8(2); u16(i); u8(s[0]); u32(s[1]); u8(s[2]); u32(s[3]); u32(s[4]); u32(s[5]); u8(s[6]); });
  const h = Buffer.alloc(14); h[0] = 14; h[1] = 32; h.writeUInt32LE(o.length, 4); h.write(".FIT", 8, "latin1"); const f = Buffer.concat([h, Buffer.from(o), Buffer.alloc(2)]); return f.buffer.slice(f.byteOffset, f.byteOffset + f.length);
}
const N = 0xFFFFFFFF, W5 = fit([[0, 1200000, 2, 0, N, N, 2], [0, 300000, 4, 0, 1250, 1270, 0], [0, 240000, 2, 0, N, N, 4], [6, 1, 2, 5, N, N, 255], [0, 900000, 2, 0, N, N, 3]]);
if (process.env.WRITE_FIT) fs.writeFileSync(process.env.WRITE_FIT, Buffer.from(W5));
test("reads a FIT workout with repeats", () => {
  const w = parseFit(W5), p = planBlocks(w, { ftp: 250, easySpeed: 3 }); A.equal(w.name, "Hills"); A.equal(w.sport, "bike");
  const k = p.filter(x => x.kind === "work"); A.equal(k.length, 5); A.ok(k.every(x => x.time === 300 && x.watts === 260)); A.equal(p[0].time, 1200); A.equal(p.filter(x => x.kind === "rest" ).length, 4); A.equal(p.at(-1).kind, "cool");
});
test("rejects a file that is not FIT", () => A.throws(() => parseFit(new ArrayBuffer(40)), /not a FIT/));
test("hill repeats follow the workout", () => {
  const p = planBlocks(parseFit(W5), { ftp: 250, easySpeed: 3 }), r = e.hills({ ...ST }, p); A.ok(r.length >= 3);
  for (const l of r) {
    sound(l); const w = l.phases.filter(x => x.kind === "work"); A.equal(w.length, 5); const h = d => l.coords.find(c => c[3] >= d - 1)[2];
    for (const x of w) { A.equal(x.time, 300); A.ok((h(x.to) - h(x.from)) / (x.to - x.from) > .02, "efforts go up"); }
    for (const x of l.phases.filter(x => x.kind === "rest")) A.ok(h(x.to) < h(x.from), "rests go down");
  }
});
test("workout on one loop", () => { const p = planBlocks(parseFit(W5), { ftp: 250, easySpeed: 3 }), r = e.workoutLoop({ ...ST, mode: "bike", power: 180, mass: 82, n: 4 }, p, () => { }); A.ok(r.length >= 3); for (const l of r) { sound(l); A.ok(l.downhill < .35); } });
test("prefers roads the athlete already uses", () => {
  const q = { ...ST, distance: 40000 }, plain = e.loops(q), mine = { bike: {} }; plain.at(-1).edges.forEach(x => mine.bike[x] = 10);
  const f = new Engine(b.buffer.slice(b.byteOffset, b.byteOffset + b.length), { bike: [], run: [] }, mine), avg = r => r.reduce((a, l) => a + l.known, 0) / r.length;
  const on = f.loops({ ...q, known: 1 }), off = f.loops({ ...q, known: 0 }); on.forEach(l => sound(l)); A.ok(avg(on) > avg(off) + .1, `${avg(on)} against ${avg(off)}`);
});
