/* Read a structured workout (.fit workout file or .zwo) and turn it into a flat list of blocks:
   {kind: "warm"|"work"|"rest"|"cool", time (s), watts|null, ftp (fraction)|null, speed (m/s)|null} */
"use strict";
function parseFit(buf) {
  const v = new DataView(buf), hs = v.getUint8(0);
  if (buf.byteLength < 14 || String.fromCharCode(v.getUint8(8), v.getUint8(9), v.getUint8(10), v.getUint8(11)) !== ".FIT") throw Error("This is not a FIT file.");
  const end = Math.min(buf.byteLength, hs + v.getUint32(4, true)), defs = {}, msgs = []; let p = hs;
  while (p < end) {
    const h = v.getUint8(p++), comp = h & 0x80, loc = comp ? (h >> 5) & 3 : h & 15;
    if (!comp && h & 0x40) {
      const le = v.getUint8(p + 1) === 0, num = v.getUint16(p + 2, le), n = v.getUint8(p + 4), f = []; p += 5; let dev = 0;
      for (let i = 0; i < n; i++, p += 3) f.push([v.getUint8(p), v.getUint8(p + 1), v.getUint8(p + 2) & 31]);
      if (h & 0x20) { const k = v.getUint8(p++); for (let i = 0; i < k; i++, p += 3) dev += v.getUint8(p + 1); }
      defs[loc] = { le, num, f, dev };
    } else {
      const d = defs[loc]; if (!d) throw Error("This FIT file is damaged."); const m = {};
      for (const [id, size, t] of d.f) {
        if (t === 7) { let s = ""; const b = new Uint8Array(buf, p, size); for (const c of b) { if (!c) break; s += String.fromCharCode(c); } m[id] = s; }
        else if (size === 1) { const x = v.getUint8(p); if (x !== 255) m[id] = x; }
        else if (size === 2) { const x = v.getUint16(p, d.le); if (x !== 65535) m[id] = x; }
        else if (size === 4) { const x = v.getUint32(p, d.le); if (x !== 0xFFFFFFFF) m[id] = x; }
        p += size;
      }
      p += d.dev; if (d.num === 0 || d.num === 26 || d.num === 27) msgs.push([d.num, m]);
    }
  }
  const steps = msgs.filter(m => m[0] === 27).map(m => m[1]).sort((a, b) => (a[254] ?? 0) - (b[254] ?? 0));
  if (!steps.length) { const id = msgs.find(m => m[0] === 0); throw Error(id && id[1][0] === 4 ? "This FIT file is a recorded activity. Use a planned workout file." : "This FIT file has no workout steps."); }
  // fields: 1 duration type, 2 duration value, 3 target type, 4 target value (or repeat count), 5/6 custom low/high, 7 intensity
  const flat = []; let guard = 0;
  const run = (a, b) => { for (let i = a; i < b; i++) { if (++guard > 5000) throw Error("This workout is too long."); const s = steps[i]; if (s[1] === 6) { const from = Math.max(a, s[2] ?? 0), n = s[4] || 1; for (let k = 1; k < n; k++) run(from, i); } else if (!(s[1] >= 7 && s[1] <= 13)) flat.push(s); } };
  run(0, steps.length);
  const wk = (msgs.find(m => m[0] === 26) || [0, {}])[1], notes = new Set();
  const blocks = flat.map(s => {
    const b = { time: null, metres: null, watts: null, ftp: null, speed: null, intensity: s[7] }, dt = s[1], lo = s[5] || 0, hi = s[6] || lo;
    if ((dt === 0 || dt === 28) && s[2]) b.time = s[2] / 1000; else if (dt === 1 && s[2]) b.metres = s[2] / 100;
    else { b.time = s[7] === 2 || s[7] === 3 ? 600 : 300; notes.add("Some steps have no fixed time. I used 10 minutes for warm-up and cool-down, and 5 minutes for other steps."); }
    if (s[3] === 4 && hi) { if (hi > 1000) b.watts = (Math.max(lo, 1000) + hi) / 2 - 1000; else b.ftp = (lo + hi) / 200; }
    else if (s[3] === 4 && s[4]) b.ftp = [0, .5, .65, .83, .98, 1.12, 1.35, 1.6][s[4]] || null;   // power zone 1-7
    if (s[3] === 0 && hi) b.speed = (lo + hi) / 2000;
    return b;
  });
  return { name: wk[8] || "", sport: wk[4] === 1 ? "run" : wk[4] === 2 ? "bike" : null, blocks, notes: [...notes] };
}
function parseZwo(text) {
  const doc = new DOMParser().parseFromString(text, "text/xml"), w = doc.querySelector("workout"); if (!w) throw Error("This file has no workout steps.");
  const b = [], add = (time, ftp, intensity) => b.push({ time, metres: null, watts: null, ftp, speed: null, intensity }), n = (e, k) => e.hasAttribute(k) ? +e.getAttribute(k) : null;
  for (const e of w.children) {
    const t = n(e, "Duration"), p = n(e, "Power") ?? (((n(e, "PowerLow") ?? .5) + (n(e, "PowerHigh") ?? .5)) / 2);
    if (e.tagName === "IntervalsT") for (let i = 0; i < (n(e, "Repeat") || 1); i++) { add(n(e, "OnDuration"), n(e, "OnPower") ?? 1, 0); add(n(e, "OffDuration"), n(e, "OffPower") ?? .5, 4); }
    else if (t) add(t, p, e.tagName === "Warmup" ? 2 : e.tagName === "Cooldown" ? 3 : undefined);
  }
  return { name: doc.querySelector("name")?.textContent || "", sport: /run/i.test(doc.querySelector("sportType")?.textContent) ? "run" : "bike", blocks: b, notes: [] };
}
/* Decide which blocks are efforts, then join neighbours of the same kind. */
function planBlocks(w, { ftp, easySpeed }) {
  const bs = w.blocks.filter(b => b.time > 0 || b.metres > 0).map(b => ({ ...b, watts: b.watts ?? (b.ftp ? b.ftp * ftp : null) }));
  const hard = b => b.watts ? b.watts / ftp : b.speed ? b.speed / easySpeed : null;
  const marked = bs.some(b => b.intensity === 1 || b.intensity === 4), vals = bs.map(hard).filter(x => x), mid = vals.length ? (Math.min(...vals) + Math.max(...vals)) / 2 : 0, spread = vals.length && Math.max(...vals) > Math.min(...vals) * 1.15;
  for (const b of bs) {
    const h = hard(b), easy = [1, 2, 3, 4].includes(b.intensity);
    b.work = !easy && (spread && h ? h > mid : marked || bs.some(x => x.intensity === 2 || x.intensity === 3));
    if (!b.time) b.time = b.metres / (b.speed || easySpeed * (b.work ? 1.18 : 1));
  }
  const a = bs.findIndex(b => b.work), z = bs.findLastIndex(b => b.work); if (a < 0) throw Error("I found no efforts in this workout. All steps look the same.");
  const out = [];
  bs.forEach((b, i) => {
    const kind = i < a ? "warm" : i > z ? "cool" : b.work ? "work" : "rest", l = out[out.length - 1];
    if (l && l.kind === kind) { const t = l.time + b.time; for (const k of ["watts", "speed"]) l[k] = l[k] && b[k] ? (l[k] * l.time + b[k] * b.time) / t : l[k] || b[k]; l.time = t; } else out.push({ kind, time: b.time, watts: b.watts, speed: b.speed });
  });
  return out;
}
if (typeof module !== "undefined") module.exports = { parseFit, planBlocks };
