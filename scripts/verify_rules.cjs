#!/usr/bin/env node
// Lead 侧独立交叉校验脚本 (不参与站点运行): 规则模式 v1/v2 的可行性、参考解与 300 期回测
const path = require("path");
const ROOT = path.resolve(__dirname, "..");
const draws = require(path.join(ROOT, "data", "history.json")).draws;
const N = draws.length;
global.window = {};
require(path.join(ROOT, "assets", "engine.js"));
const E = global.window.SSQEngine;

const REDS = Array.from({ length: 33 }, (_, i) => i + 1);
const zoneOf = (r) => (r <= 11 ? 0 : r <= 22 ? 1 : 2);
const shape = (red) => { const odd = red.filter((x) => x % 2).length; const z = [0, 0, 0]; red.forEach((r) => z[zoneOf(r)]++); return { oe: odd + ":" + (6 - odd), zn: z.join(":") }; };
const combos = [];
for (let a = 0; a < 28; a++) for (let b = a + 1; b < 29; b++) for (let c = b + 1; c < 30; c++)
for (let e = c + 1; e < 31; e++) for (let f = e + 1; f < 32; f++) for (let g = f + 1; g < 33; g++) combos.push([REDS[a], REDS[b], REDS[c], REDS[e], REDS[f], REDS[g]]);
function ctx(i) {
  const prevRed = draws[i - 1].red;
  const cnt = Array(34).fill(0); for (let j = i - 100; j < i; j++) draws[j].red.forEach((r) => cnt[r]++);
  let hot = 1, hb = -1; for (let x = 1; x <= 33; x++) if (cnt[x] > hb) { hb = cnt[x]; hot = x; }
  const lastSeen = Array(34).fill(-1);
  for (let j = i - 1; j >= 0; j--) draws[j].red.forEach((r) => { if (lastSeen[r] < 0) lastSeen[r] = j; });
  const omission = Array(34).fill(0); for (let x = 1; x <= 33; x++) omission[x] = lastSeen[x] < 0 ? i : (i - 1 - lastSeen[x]);
  const seen = new Set(); for (let j = i - 100; j < i; j++) draws[j].red.forEach((r) => seen.add(r));
  const missing = []; for (let x = 1; x <= 33; x++) if (!seen.has(x)) missing.push(x);
  return { prevRed, prevShape: shape(prevRed), hot, hotCount: hb, omission, missing, cnt };
}
function cands(i, variant) {
  const c = ctx(i), prev = new Set(c.prevRed), out = [];
  for (const red of combos) {
    if (!red.includes(c.hot)) continue;
    let ov = 0; for (const r of red) if (prev.has(r)) ov++;
    if (ov !== 1) continue;
    const s = shape(red);
    if (s.oe === c.prevShape.oe) continue;
    if (s.zn === c.prevShape.zn) continue;
    if (variant === "user-v2") {
      if (["2:4", "3:3", "4:2"].indexOf(s.oe) < 0) continue;
      if (s.zn.indexOf("0") >= 0) continue;
      let cold = 0; for (const r of red) if (c.omission[r] >= 15) cold++;
      if (cold !== 1) continue;
    }
    out.push(red);
  }
  return { list: out, ctx: c };
}
function pickDet(list) {
  let best = null, bk = Infinity;
  for (const c of list) { const sum = c.reduce((a, b) => a + b, 0); const key = Math.abs(sum - 100.82) * 1000 + c[0] + c[1] / 100; if (key < bk) { bk = key; best = c; } }
  return best;
}
function sevenOf(pick, c) {
  const prev = new Set(c.prevRed); let best = -1, bk = -1;
  for (const r of REDS) { if (pick.indexOf(r) >= 0 || prev.has(r)) continue; const key = c.cnt[r] * 100 - r; if (key > bk) { bk = key; best = r; } }
  return best;
}
function blueOf(i, variant) {
  const blueCnt = Array(17).fill(0), blueLast = Array(17).fill(-1);
  for (let j = 0; j < i; j++) { blueCnt[draws[j].blue]++; if (blueLast[draws[j].blue] < 0) blueLast[draws[j].blue] = j; }
  const cold = []; for (let b = 1; b <= 16; b++) if (blueLast[b] < i - 30) cold.push(b);
  const rank = (arr) => arr.slice().sort((x, y) => blueCnt[y] - blueCnt[x] || x - y);
  const coldRanked = rank(cold.length ? cold : Array.from({ length: 16 }, (_, k) => k + 1));
  const hotRanked = rank(Array.from({ length: 16 }, (_, k) => k + 1));
  if (variant === "user-v1") { const a = coldRanked[0], b = coldRanked.find((x) => x !== a); return [a, b]; }
  const a = coldRanked[0]; const b = hotRanked.find((x) => x !== a); return [a, b];
}
const lvlOf = (r, b) => r === 6 && b ? 1 : r === 6 ? 2 : r === 5 && b ? 3 : r === 5 || (r === 4 && b) ? 4 : r === 4 || (r === 3 && b) ? 5 : b ? 6 : 0;
const PM = { 1: 6484212, 2: 152569, 3: 3000, 4: 200, 5: 10, 6: 5 };

// 参考解
for (const v of ["user-v1", "user-v2"]) {
  const { list, ctx: c } = cands(N, v);
  const pick = pickDet(list), s7 = sevenOf(pick, c), blues = blueOf(N, v);
  console.log("[" + v + "] 候选 " + list.length + " | 单式 " + pick.join(" ") + " + " + blues[0] + " | 7+2 " + [...pick, s7].sort((a, b) => a - b).join(" ") + " | 蓝 " + blues.join(" "));
}
// 300 期回测
const acc = { engine: { rh: 0, bh: 0, pay: 0 }, "user-v1": { rh: 0, bh: 0, pay: 0 }, "user-v2": { rh: 0, bh: 0, pay: 0 }, random: { rh: 0, bh: 0, pay: 0 } };
const T = 300;
for (let i = N - T; i < N; i++) {
  const aRed = draws[i].red, aBlue = draws[i].blue;
  for (const v of ["user-v1", "user-v2"]) {
    const { list } = cands(i, v); const pick = pickDet(list); if (!pick) continue;
    const blues = blueOf(i, v);
    const hits = pick.filter((x) => aRed.includes(x)).length, bh = blues[0] === aBlue; // 单式只买 1 个蓝球
    acc[v].rh += hits; acc[v].bh += bh ? 1 : 0; acc[v].pay += PM[lvlOf(hits, bh)] || 0;
  }
  const rec = E.recommend(draws.slice(0, i), draws[i].issue, { hitStats: false });
  const h1 = rec.single.red.filter((x) => aRed.includes(x)).length, b1 = rec.single.blue === aBlue;
  acc.engine.rh += h1; acc.engine.bh += b1 ? 1 : 0; acc.engine.pay += PM[lvlOf(h1, b1)] || 0;
  let seed = 12345 + i; const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  const s = new Set(); while (s.size < 6) s.add(1 + Math.floor(rnd() * 33));
  const rb = 1 + Math.floor(rnd() * 16);
  const hr = [...s].filter((x) => aRed.includes(x)).length, br = rb === aBlue;
  acc.random.rh += hr; acc.random.bh += br ? 1 : 0; acc.random.pay += PM[lvlOf(hr, br)] || 0;
}
console.log("\n=== 最近 " + T + " 期单式回测 (固定奖金口径) ===");
for (const k of ["engine", "user-v1", "user-v2", "random"]) {
  const a = acc[k];
  console.log(k.padEnd(8) + " 平均红球 " + (a.rh / T).toFixed(3) + " | 蓝命中率 " + (100 * a.bh / T).toFixed(2) + "% | 返奖率 " + (100 * a.pay / (T * 2)).toFixed(2) + "%");
}
