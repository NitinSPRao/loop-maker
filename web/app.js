"use strict";
{
const $ = id => document.getElementById(id), esc = s => String(s).replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
const PLACES = [["Stanford, the Oval", 37.4289, -122.1696], ["Palo Alto, University Ave", 37.4437, -122.1651], ["Page Mill Park and Ride", 37.3817, -122.1637], ["Los Altos Hills Town Hall", 37.3838, -122.1375],
  ["Downtown Los Altos", 37.3795, -122.1167], ["Portola Valley, Alpine and Portola Rd", 37.3812, -122.2145], ["Woodside, Cañada Rd", 37.4299, -122.2539], ["Edgewood Park", 37.4735, -122.2790], ["Menlo Park, Caltrain", 37.4545, -122.1822], ["Mountain View, Castro St", 37.3937, -122.0790], ["Skyline and Highway 84 (Alice's)", 37.3868, -122.2650]];
const LIM = { bike: { dist: [5, 100, 30], time: [30, 420, 120] }, run: { dist: [2, 26, 6], time: [15, 240, 60] } };
const TERRAIN = [[37.160316546736766, -122.54150390625], [37.631634755806445, -121.92635536193848]], MI = 1609.344;
const radio = n => document.querySelector(`input[name=${n}]:checked`).value;
let start = [37.4289, -122.1696], loops = [], sel = 0, job = 0, seed = 0, ready = false, asked = null, saver = null, file = null;
const metric = () => $("metric").checked, D = m => metric() ? m / 1000 : m / MI, du = () => metric() ? "km" : "mi", H = m => Math.round(metric() ? m : m * 3.28084).toLocaleString("en-US"), hu = () => metric() ? "m" : "ft";
const hm = s => { const m = Math.round(s / 60); return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, "0")}`; };

// ---- form -------------------------------------------------------------------------------
$("place").innerHTML = PLACES.map((p, i) => `<option value="${i}">${esc(p[0])}</option>`).join("") + `<option value="map">Point on the map</option>`;
const KEEP = ["amount", "power", "mass", "ftp", "pmin", "psec", "wu", "reps", "on", "off", "cd"], TICK = ["unpaved", "metric", "mymap"];
function save() { try { localStorage.setItem("loopmaker", JSON.stringify({ mode: radio("mode"), by: radio("by"), terrain: radio("terrain"), style: radio("style"), known: radio("known"), start, place: $("place").value, v: Object.fromEntries(KEEP.map(k => [k, $(k).value])), c: Object.fromEntries(TICK.map(k => [k, $(k).checked])) })); } catch { } }
function limits(reset) {
  const w = radio("by") === "work", hills = radio("style") === "hills"; $("amt").hidden = w; $("wbox").hidden = !w; $("terr").hidden = w && hills;
  $("stylenote").textContent = hills ? "Warm up to a climb, efforts up, recoveries down, then home." : "One loop as long as the workout, with the efforts kept off descents.";
  const m = radio("mode"), by = w ? "time" : radio("by"), k = by === "dist" && metric() ? 1.609 : 1, [a, b, d] = LIM[m][by].map(v => Math.round(v * k));
  for (const i of ["slide", "amount"]) { $(i).min = a; $(i).max = b; } $("slide").step = by === "time" ? 5 : m === "run" ? .5 : 1; $("amount").step = "any";
  if (reset) $("amount").value = d;
  $("slide").value = $("amount").value; $("unit").textContent = by === "time" ? "min" : du();
  $("bikeset").hidden = m !== "bike"; $("runset").hidden = m !== "run";
  document.querySelectorAll(".wu").forEach(e => e.textContent = metric() ? "kg" : "lb"); document.querySelectorAll(".du").forEach(e => e.textContent = metric() ? "km" : "mile");
}
try {
  const s = JSON.parse(localStorage.getItem("loopmaker"));
  if (s) {
    for (const n of ["mode", "by", "terrain", "style", "known"]) { const e = document.querySelector(`input[name=${n}][value=${s[n]}]`); if (e) e.checked = true; }
    for (const k of KEEP) if (s.v[k]) $(k).value = s.v[k]; for (const k of TICK) $(k).checked = !!s.c[k];
    start = s.start; $("place").value = s.place;
  } else $("amount").value = 30;
} catch { $("amount").value = 30; }
limits();
$("f").addEventListener("input", e => {
  const t = e.target;
  if (t.id === "slide") $("amount").value = t.value; else if (t.id === "amount") $("slide").value = t.value;
  if (t.name === "style") limits();
  if (t.name === "mode") { $("unpaved").checked = t.value === "run"; limits(true); } else if (t.name === "by") limits(t.value !== "work");
  if (["ftp", "pmin", "psec", "mode"].includes(t.id || t.name) || t.name === "mode") plan();
  if (t.id === "metric") {                      // keep the same real values in the new unit
    const k = metric() ? 1.609344 : 1 / 1.609344, w = metric() ? .453592 : 1 / .453592, p = (+$("pmin").value * 60 + +$("psec").value) / k;
    if (radio("by") === "dist") $("amount").value = +($("amount").value * k).toFixed(1); $("mass").value = Math.round($("mass").value * w); $("pmin").value = Math.floor(Math.round(p) / 60); $("psec").value = Math.round(p) % 60; limits(); cards(); profile();
  }
  if (t.id === "mymap" || t.name === "mode") myRoads();
  if (t.id === "place" && t.value !== "map") { const p = PLACES[t.value]; setStart([p[1], p[2]], true); }
  if (t.id !== "mymap") { seed = 0; $("golab").textContent = ready ? "Find loops" : "Loading map…"; } save();
});
$("f").addEventListener("submit", e => { e.preventDefault(); find(); });

// ---- workout ----------------------------------------------------------------------------
const easy = () => 1000 / ((+$("pmin").value * 60 + +$("psec").value) / (metric() ? 1 : 1.609344));
function blocks() {
  if (file) return planBlocks(file, { ftp: +$("ftp").value || 250, easySpeed: easy() });
  const v = id => +$(id).value, n = Math.round(v("reps")); if (!(n >= 1 && n <= 40 && v("on") >= .25 && v("on") <= 60 && v("off") >= 0 && v("off") <= 60 && v("wu") >= 0 && v("wu") <= 120 && v("cd") >= 0 && v("cd") <= 120)) throw Error("Check the workout numbers.");
  const o = [{ kind: "warm", time: v("wu") * 60 }]; for (let i = 0; i < n; i++) { o.push({ kind: "work", time: v("on") * 60 }); if (i < n - 1 && v("off")) o.push({ kind: "rest", time: v("off") * 60 }); } o.push({ kind: "cool", time: v("cd") * 60 }); return o;
}
const ms = s => `${Math.floor(Math.round(s) / 60)}:${String(Math.round(s) % 60).padStart(2, "0")}`;
function plan() {
  $("plan").hidden = !file; $("own").hidden = !!file; $("flab").textContent = file ? "Open a different file" : "Open a workout file (.fit or .zwo)"; if (!file) return;
  try {
    const b = blocks(), T = b.reduce((a, x) => a + x.time, 0), w = b.filter(x => x.kind === "work"); let x = 0;
    $("psvg").innerHTML = b.map(k => { const W = k.time / T * 100, h = { work: 52, rest: 16, warm: 24, cool: 20 }[k.kind], o = `<rect x="${x}%" y="${56 - h}" width="${Math.max(W - .4, .3)}%" height="${h}" rx="2" fill="${k.kind === "work" ? "var(--hot)" : "var(--dim)"}"/>`; x += W; return o; }).join("");
    const same = w.every(k => Math.abs(k.time - w[0].time) < 2); $("ptext").textContent = `${file.name || "Workout"}: ${w.length} ${w.length === 1 ? "effort" : "efforts"} of ${same ? ms(w[0].time) : ms(Math.min(...w.map(k => k.time))) + " to " + ms(Math.max(...w.map(k => k.time)))}${w[0].watts ? `, about ${Math.round(w.reduce((a, k) => a + (k.watts || 0), 0) / w.length)} W` : ""}. ${hm(T)} in total. ${file.notes.join(" ")}`;
  } catch (e) { $("ptext").textContent = e.message; $("psvg").innerHTML = ""; }
}
$("file").addEventListener("change", async () => {
  const f = $("file").files[0]; $("file").value = ""; if (!f) return;
  try { const w = /\.zwo$/i.test(f.name) ? parseZwo(await f.text()) : parseFit(await f.arrayBuffer()); if (!w.name) w.name = f.name.replace(/\.\w+$/, ""); file = w; if (w.sport && w.sport !== radio("mode")) { $("m-" + w.sport).checked = true; $("unpaved").checked = w.sport === "run"; limits(); } blocks(); seed = 0; $("golab").textContent = ready ? "Find loops" : "Loading map…"; say(""); }
  catch (e) { file = null; say(e.message || "I could not read this file.", true); } plan();
});
$("clear").addEventListener("click", () => { file = null; seed = 0; plan(); });

// ---- map --------------------------------------------------------------------------------
const map = L.map("map", { minZoom: 10, maxZoom: 17, maxBounds: L.latLngBounds(TERRAIN).pad(.05), zoomControl: false, attributionControl: false }).setView(start, 12);
L.control.zoom({ position: "topright" }).addTo(map); L.control.scale({ position: "bottomleft" }).addTo(map);
map.createPane("ground").style.zIndex = 100; L.imageOverlay("terrain.jpg", TERRAIN, { pane: "ground" }).addTo(map);
const pin = L.marker(start, { draggable: true, icon: L.divIcon({ className: "pin", iconSize: [26, 26] }), title: "Start", zIndexOffset: 500 }).addTo(map);
function setStart(p, move) { start = p; pin.setLatLng(p); if (move) map.panTo(p); seed = 0; if (ready) $("golab").textContent = "Find loops"; save(); }
map.on("click", e => { $("place").value = "map"; setStart([e.latlng.lat, e.latlng.lng]); });
pin.on("dragend", () => { const p = pin.getLatLng(); $("place").value = "map"; setStart([p.lat, p.lng]); });
const routes = L.layerGroup().addTo(map), dot = L.marker(start, { interactive: false, icon: L.divIcon({ className: "dot", iconSize: [16, 16] }) });

// Roads are drawn here from the same data the engine uses, so no outside map service is needed.
const Z = 14, WORLD = 256 * 2 ** Z, wx = lon => (lon + 180) / 360 * WORLD, wy = lat => (1 - Math.asinh(Math.tan(lat * Math.PI / 180)) / Math.PI) / 2 * WORLD;
const STYLE = { trunk: [4, "#e9b48d", 10], primary: [3.6, "#f0c596", 10], secondary: [3, "#f7e3a8", 10], tertiary: [2.6, "#fffdf2", 11], unclassified: [2, "#fff", 12], residential: [1.7, "#fff", 13], living_street: [1.6, "#fff", 13],
  service: [1.1, "#fff", 14.5], cycleway: [1.5, "#2c7fb0", 12, 1], path: [1.1, "#9a6a3c", 13, 1], track: [1.2, "#9a6a3c", 13, 1], bridleway: [1, "#9a6a3c", 14, 1], footway: [.9, "#a88c6c", 15, 1], pedestrian: [1.5, "#e9ddcf", 14], steps: [1, "#a88c6c", 15, 1] };
const ORDER = ["steps", "footway", "service", "pedestrian", "bridleway", "path", "track", "residential", "living_street", "unclassified", "cycleway", "tertiary", "secondary", "primary", "trunk"];
function basemap(g) {
  const N = g.px.length, X = new Float32Array(N), Y = new Float32Array(N), ox = wx(-122.6), oy = wy(37.7), cell = 128, bins = new Map();
  for (let i = 0; i < N; i++) { X[i] = wx(g.px[i] / MX + LON0) - ox; Y[i] = wy(g.py[i] / MY + LAT0) - oy; }
  for (let e = 0; e < g.m; e++) {
    let a = 1e9, b = -1e9, c = 1e9, d = -1e9; for (let i = g.poff[e]; i < g.poff[e + 1]; i++) { a = Math.min(a, X[i]); b = Math.max(b, X[i]); c = Math.min(c, Y[i]); d = Math.max(d, Y[i]); }
    for (let i = Math.floor(a / cell); i <= b / cell; i++) for (let j = Math.floor(c / cell); j <= d / cell; j++) { const k = i * 1000 + j, v = bins.get(k); if (v) v.push(e); else bins.set(k, [e]); }
  }
  const free = g.freeway.map(l => l.map(([a, b]) => [wx(a) - ox, wy(b) - oy])), seen = new Int32Array(g.m); let stamp = 0;
  const rank = ORDER.map(c => g.classes.indexOf(c));
  const Layer = L.GridLayer.extend({ createTile(co) {
    const r = devicePixelRatio > 1 ? 2 : 1, t = L.DomUtil.create("canvas", "leaflet-tile"), c = t.getContext("2d"), z = co.z, k = 2 ** (z - Z); t.width = t.height = 256 * r; c.scale(r, r);
    const x0 = co.x * 256 / k - ox, y0 = co.y * 256 / k - oy, w = 256 / k, pad = 8 / k, by = rank.map(() => []), grow = z < 12 ? .55 : z < 14 ? .8 : z < 15 ? 1.4 : z < 16 ? 2.2 : 3.4; stamp++;
    const cls = new Map(rank.map((a, i) => [a, i])), show = ORDER.map(o => STYLE[o][2] <= z + .5);
    for (let i = Math.floor((x0 - pad) / cell); i <= (x0 + w + pad) / cell; i++) for (let j = Math.floor((y0 - pad) / cell); j <= (y0 + w + pad) / cell; j++) for (const e of bins.get(i * 1000 + j) || []) { if (seen[e] === stamp) continue; seen[e] = stamp; const q = cls.get(g.cls[e]); if (q !== undefined && show[q]) by[q].push(e); }
    const trace = es => { c.beginPath(); for (const e of es) for (let i = g.poff[e], s = i; i < g.poff[e + 1]; i++) c[i === s ? "moveTo" : "lineTo"]((X[i] - x0) * k, (Y[i] - y0) * k); };
    c.lineCap = c.lineJoin = "round";
    by.forEach((es, q) => { const s = STYLE[ORDER[q]]; if (!es.length || s[3]) return; trace(es); c.strokeStyle = "#8a8f80"; c.lineWidth = s[0] * grow + (z < 13 ? .8 : 1.6); c.stroke(); });
    c.beginPath(); for (const l of free) l.forEach(([a, b], i) => c[i ? "lineTo" : "moveTo"]((a - x0) * k, (b - y0) * k)); c.strokeStyle = "#a89a92"; c.lineWidth = 4 * grow + 1; c.stroke(); c.strokeStyle = "#d9cbc2"; c.lineWidth = 4 * grow - .4; c.stroke();
    by.forEach((es, q) => { const s = STYLE[ORDER[q]]; if (!es.length) return; trace(es); c.setLineDash(s[3] && ORDER[q] !== "cycleway" && z > 13 ? [4, 3] : []); c.strokeStyle = s[1]; c.lineWidth = Math.max(.7, s[0] * (s[3] ? Math.min(grow, 1.6) : grow)); c.stroke(); }); c.setLineDash([]);
    // names: the longest piece of each road in this tile, if the text fits
    if (z >= 12) {
      const best = new Map(); by.forEach((es, q) => { if (z < 13 ? q < 11 : z < 15 ? q < 8 && ![5, 6].includes(q) : q < 1) return; for (const e of es) { const n = g.name[e]; if (n && (!best.has(n) || g.length[e] > g.length[best.get(n)[0]])) best.set(n, [e, q]); } });
      const boxes = []; c.textAlign = "center"; c.textBaseline = "middle"; c.lineWidth = 3; c.strokeStyle = "#fffffff0"; c.fillStyle = "#2b352e"; c.font = `600 ${z < 14 ? 10.5 : 12}px Overpass, sans-serif`;
      for (const [n, [e, q]] of [...best].sort((a, b) => b[1][1] - a[1][1])) {
        const i = (g.poff[e] + g.poff[e + 1]) >> 1, a = i - 1, x = ((X[a] + X[i]) / 2 - x0) * k, y = ((Y[a] + Y[i]) / 2 - y0) * k; let an = Math.atan2(Y[i] - Y[a], X[i] - X[a]); if (Math.abs(an) > Math.PI / 2) an += Math.PI;
        const s = g.names[n], tw = c.measureText(s).width / 2 + 3, bw = Math.abs(Math.cos(an)) * tw + 7, bh = Math.abs(Math.sin(an)) * tw + 7;
        if (x - bw < 0 || x + bw > 256 || y - bh < 0 || y + bh > 256 || boxes.some(b => Math.abs(b[0] - x) < b[2] + bw && Math.abs(b[1] - y) < b[3] + bh)) continue;
        boxes.push([x, y, bw, bh]); c.save(); c.translate(x, y); c.rotate(an); c.strokeText(s, 0, 0); c.fillText(s, 0, 0); c.restore();
      }
    }
    return t;
  } });
  const layer = new Layer({ maxNativeZoom: 17 }).addTo(map); document.fonts?.ready.then(() => layer.redraw());
}

let G = null, mine = null, mineLayer = null;   // your own roads, wider = used more often
function myRoads() {
  mineLayer?.remove(); mineLayer = null; if (!mine || !G || !$("mymap").checked) return; const steps = [[], [], []];
  for (const [e, n] of Object.entries(mine[radio("mode")])) { const l = []; for (let i = G.poff[e]; i < G.poff[+e + 1]; i++) l.push([G.py[i] / MY + LAT0, G.px[i] / MX + LON0]); steps[n < 3 ? 0 : n < 10 ? 1 : 2].push(l); }
  mineLayer = L.layerGroup(steps.map((s, i) => L.polyline(s, { pane: "mine", renderer: L.canvas({ pane: "mine" }), interactive: false, color: "#6a1fc2", weight: [2.5, 4.5, 7][i], opacity: [.55, .65, .75][i] }))).addTo(map);
}
map.createPane("mine").style.zIndex = 350;

// ---- search -----------------------------------------------------------------------------
let worker;
async function boot() {
  const r = await fetch("graph.bin"); if (!r.ok) throw Error("The road data did not load.");
  const total = 17.1e6, parts = []; let got = 0; const rd = r.body.getReader();
  for (;;) { const { done, value } = await rd.read(); if (done) break; parts.push(value); got += value.length; $("golab").textContent = `Loading map… ${(got / 1e6).toFixed(0)} MB`; $("bar").style.width = Math.min(100, got / total * 100) + "%"; }
  const buf = await new Blob(parts).arrayBuffer(), fav = await (await fetch("favourites.json")).json();
  try { const r = await fetch("mine.json"); if (r.ok) mine = await r.json(); } catch { } $("knownbox").hidden = !mine;
  const src = await (await fetch("engine.js")).text(); worker = new Worker(URL.createObjectURL(new Blob([src], { type: "text/javascript" })));
  worker.onerror = () => fail("The route engine did not start in this browser.");
  worker.onmessage = ({ data }) => {
    if (data.ready) { ready = true; $("go").disabled = false; $("bar").style.width = 0; find(); return; }
    if (data.id !== job) { if (!data.id && data.error) fail(data.error); return; }
    if (data.progress) { $("bar").style.width = data.progress * 100 + "%"; return; }
    $("go").disabled = false; $("bar").style.width = 0;
    if (data.error) return fail(data.error);
    loops = data.loops; sel = 0; seed++; $("golab").textContent = loops.length ? "Find others" : "Find loops"; say(loops.length ? "" : "No good loop found. Change the length a little, allow dirt, or move the start."); cards(); show(true);
  };
  worker.postMessage({ graph: buf, favourites: fav, mine }); G = readGraph(buf); basemap(G); myRoads();
}
function say(t, bad) { $("msg").hidden = !t; $("msg").textContent = t; $("msg").className = bad ? "bad" : ""; }
function fail(t) { $("go").disabled = !ready; $("golab").textContent = ready ? "Find loops" : "Could not load"; $("bar").style.width = 0; say(t, true); }
function find() {
  if (!ready) return; const a = +$("amount").value, by = radio("by"), mode = radio("mode"), lim = [+$("slide").min, +$("slide").max], wk = by === "work";
  if (!wk && !(a >= lim[0] && a <= lim[1])) return say(`Set a length from ${lim[0]} to ${lim[1]} ${$("unit").textContent}.`, true);
  const pace = (+$("pmin").value * 60 + +$("psec").value) / (metric() ? 1 : 1.609344), mass = +$("mass").value * (metric() ? 1 : .453592), power = +$("power").value;
  if (mode === "run" ? !(pace >= 110 && pace <= 900) : !(power >= 60 && power <= 450 && mass >= 35 && mass <= 200 && +$("ftp").value >= 80 && +$("ftp").value <= 600)) { $("more").open = true; return say(mode === "run" ? "Check your running pace." : "Check your power and weight.", true); }
  asked = { mode, lat: start[0], lon: start[1], terrain: radio("terrain"), unpaved: $("unpaved").checked, pace, power, mass, seed, n: 4, known: mine ? +radio("known") : 0, [by === "dist" ? "distance" : "duration"]: by === "dist" ? a * (metric() ? 1000 : MI) : a * 60 };
  let bl = null; if (wk) { delete asked.duration; try { bl = blocks(); if (mode === "bike") for (const b of bl) if (b.kind === "work" && !b.watts) b.watts = +$("ftp").value; } catch (e) { return say(e.message, true); } }
  job++; $("go").disabled = true; $("golab").textContent = "Finding loops…"; say(""); worker.postMessage({ id: job, q: asked, blocks: bl, style: radio("style") });
}

// ---- results ----------------------------------------------------------------------------
function steps(l) {
  if (!l.phases) return ""; const w = l.phases.filter(p => p.kind === "work"), r = l.phases.filter(p => p.kind === "rest"), f = k => l.phases.find(p => p.kind === k), same = a => a.every(p => Math.abs(p.time - a[0].time) < 5), o = [];
  if (f("warm")) o.push(`Warm-up ${ms(f("warm").time)}`);
  if (l.climb) {
    o.push(`${w.length} × ${same(w) ? ms(w[0].time) : "your efforts"} up ${esc(l.climb.name)}: ${(l.climb.grade * 100).toFixed(1)}% average, ${D(l.climb.length).toFixed(2)} ${du()}, ${H(l.climb.gain)} ${hu()}`);
    if (r.length) { const t = same(r) ? ms(r[0].time) : `${ms(Math.min(...r.map(p => p.time)))} to ${ms(Math.max(...r.map(p => p.time)))}`, spin = Math.max(...r.map(p => p.spin)), late = l.climb.restOff > .05;
      o.push(`Recover ${t} on the way down${late ? ` (the plan has ${ms(r[0].want)}; this descent is longer)` : ""}${l.climb.partial ? ". Turn before the foot, so each effort starts higher" : spin > 10 ? `, with ${ms(spin)} easy at the foot` : ""}`); }
  } else o.push(`${w.length} efforts, ${l.downhill < .01 ? "none" : Math.round(l.downhill * 100) + "%"} of that time on descents`);
  if (f("cool")) o.push(`Cool-down ${ms(f("cool").time)}`);
  return `<ol class="steps">${o.map(x => `<li>${x}</li>`).join("")}</ol>`;
}
function cards() {
  $("list").innerHTML = loops.map((l, i) => `<li><button type="button" class="card" aria-pressed="${i === sel}" data-i="${i}"><span class="nums"><span>${D(l.distance).toFixed(1)} ${du()}</span><span>${H(l.ascent)} ${hu()} up</span><span>${hm(l.duration)}</span></span>
<div class="via">${l.climb ? `<b>${esc(l.climb.name)}</b>, ` : ""}${esc(l.roads.slice(0, 5).map(r => r[0]).join(", "))}${D(l.unpaved) >= .1 ? `. ${D(l.unpaved).toFixed(1)} ${du()} unpaved` : ""}${l.repeat > .03 ? `. ${Math.round(l.repeat * 100)}% repeated` : ""}${mine ? `. ${Math.round(l.known * 100)}% on roads you know` : ""}</div></button>${i === sel ? steps(l) + `<div class="acts"><button type="button" data-act="save">${saver === false ? "Copy GPX" : "Save GPX"}</button><button type="button" data-act="fit">Show all of it</button></div>` : ""}</li>`).join("");
}
$("list").addEventListener("click", e => {
  const b = e.target.closest("button"); if (!b) return;
  if (b.dataset.i) { sel = +b.dataset.i; cards(); show(true); document.querySelector(`.card[data-i="${sel}"]`).focus({ preventScroll: true }); } else if (b.dataset.act === "fit") show(true); else gpx(b);
});
function show(fit) {
  const LL = (l, a = 0, b = Infinity) => l.coords.filter(c => c[3] >= a && c[3] <= b).map(c => [c[0], c[1]]);
  routes.clearLayers(); dot.remove();
  loops.forEach((l, i) => { if (i !== sel) L.polyline(LL(l), { color: "#5d3a56", weight: 3.5, opacity: .55 }).on("click", ev => { L.DomEvent.stop(ev); sel = i; cards(); show(); }).addTo(routes); });
  const l = loops[sel]; if (l) {
    L.polyline(LL(l), { color: "#fff", weight: 9, opacity: .95, interactive: false }).addTo(routes); const main = L.polyline(LL(l), { color: l.phases ? "#3a2a44" : "#cf0f55", weight: 5, interactive: false }).addTo(routes);
    for (const p of l.phases || []) if (p.kind === "work") L.polyline(LL(l, p.from, p.to), { color: "#e8135f", weight: 7, interactive: false }).addTo(routes);
    for (let k = 1; k <= (l.climb ? 0 : 8); k++) {                        // direction arrows
      const d = l.distance * (k - .5) / 8; let i = l.coords.findIndex(c => c[3] >= d); if (i < 1) continue; const a = l.coords[Math.max(0, i - 2)], b = l.coords[Math.min(l.coords.length - 1, i + 2)], an = Math.atan2((b[1] - a[1]) * Math.cos(a[0] * Math.PI / 180), b[0] - a[0]) * 180 / Math.PI;
      L.marker([l.coords[i][0], l.coords[i][1]], { interactive: false, icon: L.divIcon({ className: "", iconSize: [20, 20], html: `<svg width="20" height="20" viewBox="-10 -10 20 20" style="transform:rotate(${an}deg)"><path d="M0-8 7 6 0 2.5-7 6Z" fill="#cf0f55" stroke="#fff" stroke-width="2" stroke-linejoin="round"/></svg>` }) }).addTo(routes);
    }
    $("prof").hidden = false; map.invalidateSize(); if (fit) map.fitBounds(main.getBounds(), { padding: [28, 28] });
  } else $("prof").hidden = true;
  profile();
}
let P = null;
function profile() {
  const l = loops[sel], v = $("svg"), W = v.clientWidth, T = v.clientHeight; if (!l || !W) return;
  let lo = Infinity, hi = -Infinity; for (const c of l.coords) { lo = Math.min(lo, c[2]); hi = Math.max(hi, c[2]); }
  const max = l.coords.at(-1)[3], span = Math.max(hi - lo, 40), x = d => 46 + d / max * (W - 56), y = h => T - 20 - (h - lo) / span * (T - 32); P = { l, x, max, W };
  const s = Math.max(1, Math.floor(l.coords.length / (W * 1.5))), p = l.coords.filter((c, i) => i % s === 0 || i === l.coords.length - 1).map(c => `${x(c[3]).toFixed(1)} ${y(c[2]).toFixed(1)}`).join("L");
  const tot = D(max), st = [1, 2, 5, 10, 20].find(k => tot / k <= (W < 500 ? 5 : 9)) || 25; let t = ""; for (let k = st; k < tot - st * .3; k += st) t += `<text x="${x(k / tot * max)}" y="${T - 4}" text-anchor="middle">${k}</text>`;
  v.innerHTML = (l.phases || []).filter(p => p.kind === "work").map(p => `<rect x="${x(p.from)}" y="6" width="${Math.max(1.5, x(p.to) - x(p.from))}" height="${T - 26}" fill="var(--hot)" opacity=".28"/>`).join("") + `<path d="M${p}L${x(max)} ${T - 20}L${x(0)} ${T - 20}Z" fill="var(--hot)" opacity=".18"/><path d="M${p}" fill="none" stroke="var(--hot)" stroke-width="2" stroke-linejoin="round"/>
<text x="40" y="${y(lo + Math.max(hi - lo, 1)) + 5}" text-anchor="end">${H(hi)}</text><text x="40" y="${T - 18}" text-anchor="end">${H(lo)}</text>${t}<text x="${W - 8}" y="${T - 4}" text-anchor="end">${du()}</text><line id="cur" y1="4" y2="${T - 20}" stroke="var(--ink)" hidden/>`;
  $("read").textContent = `Low ${H(lo)} ${hu()}, high ${H(hi)} ${hu()}. Move along the profile to see the place on the map.`;
}
$("svg").addEventListener("pointermove", e => {
  if (!P) return; const r = $("svg").getBoundingClientRect(), d = Math.max(0, Math.min(1, (e.clientX - r.left - 46) / (P.W - 56))) * P.max, c = P.l.coords; let a = 0, b = c.length - 1; while (a < b) { const m = (a + b) >> 1; if (c[m][3] < d) a = m + 1; else b = m; }
  const at = t => { let i = a; while (i > 0 && c[i][3] > t) i--; while (i < c.length - 1 && c[i][3] < t) i++; return c[i]; }, u = at(d - 60), w = at(d + 60), gr = (w[2] - u[2]) / Math.max(w[3] - u[3], 1) * 100;
  dot.setLatLng([c[a][0], c[a][1]]).addTo(map); const k = $("cur"); k.removeAttribute("hidden"); k.setAttribute("x1", P.x(d)); k.setAttribute("x2", P.x(d));
  $("read").textContent = `${D(d).toFixed(1)} ${du()}: height ${H(c[a][2])} ${hu()}, slope ${gr.toFixed(0)}%`;
});
$("svg").addEventListener("pointerleave", () => { dot.remove(); $("cur")?.setAttribute("hidden", ""); });
new ResizeObserver(() => { map.invalidateSize(); profile(); }).observe($("right"));

// ---- GPX --------------------------------------------------------------------------------
function wpts(l) {                       // marks where efforts start and end (one mark per place)
  const seen = new Set(); let n = 0, o = "";
  for (const p of l.phases || []) if (p.kind === "work") { n++; for (const [d, t] of [[p.from, `Effort ${n} start`], [p.to, `Effort ${n} end`]]) { const c = l.coords.find(c => c[3] >= d) || l.coords.at(-1), k = c[0].toFixed(4) + c[1].toFixed(4); if (seen.has(k)) continue; seen.add(k); o += `<wpt lat="${c[0]}" lon="${c[1]}"><ele>${c[2]}</ele><name>${t}</name></wpt>\n`; } }
  return o;
}
function gpxText(l) {
  const nm = `${asked.mode === "run" ? "Run" : "Ride"} ${D(l.distance).toFixed(1)} ${du()}, ${l.climb ? "repeats on " + l.climb.name : l.roads.slice(0, 2).map(r => r[0]).join(" and ")}`;
  return `<?xml version="1.0" encoding="UTF-8"?>\n<gpx version="1.1" creator="Loop maker" xmlns="http://www.topografix.com/GPX/1/1">\n<metadata><name>${esc(nm)}</name></metadata>\n${wpts(l)}<trk><name>${esc(nm)}</name><type>${asked.mode === "run" ? "running" : "cycling"}</type><trkseg>\n${l.coords.map(c => `<trkpt lat="${c[0]}" lon="${c[1]}"><ele>${c[2]}</ele></trkpt>`).join("\n")}\n</trkseg></trk>\n</gpx>\n`;
}
async function gpx(b) {
  const l = loops[sel], data = gpxText(l), filename = `loop-${asked.mode}-${D(l.distance).toFixed(0)}${du()}-${H(l.ascent).replace(/\D/g, "")}${hu()}.gpx`;
  try {
    if (saver) await saver.save({ filename, data });
    else if (saver === null) { const a = document.createElement("a"); a.href = URL.createObjectURL(new Blob([data], { type: "application/gpx+xml" })); a.download = filename; a.click(); }
    else { await navigator.clipboard.writeText(data); b.textContent = "Copied"; }
  } catch { b.textContent = "Not saved"; }
}
if (window.claude?.use) { saver = false; claude.use("downloads").then(d => { if (d) { saver = d; cards(); } }, () => { }); }   // null = opened as a normal web page

boot().catch(e => fail(e.message));
}
