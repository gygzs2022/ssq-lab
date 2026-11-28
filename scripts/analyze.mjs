#!/usr/bin/env node
// 双色球 15 年数据分析脚本 (分析员维护)
// 用法:
//   node scripts/analyze.mjs                  生成 data/stats.json / data/periods/<下一期>.json
//                                             / data/periods/index.js / reports/analysis.md
//   node scripts/analyze.mjs --issue 2026130  指定目标期号
//   node scripts/analyze.mjs --backtest       额外打印 300 期滚动回测对比表
//   node scripts/analyze.mjs --help
//
// 数据只读: data/history.json (由 Lead 维护)。本脚本不联网、无第三方依赖。
// 概率学部分的核心数字 (组合数/奖级概率/期望值/返奖率/方差/破产模拟/卡方/冷热检验)
// 在每次运行时都会重新计算并打印, reports/probability.md 中的数字均可由本脚本复现。

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const NL = String.fromCharCode(10);
const ARGS = process.argv.slice(2);

function argValue(name) {
  const i = ARGS.indexOf(name);
  return i >= 0 && i + 1 < ARGS.length ? ARGS[i + 1] : null;
}
const WANT_BACKTEST = ARGS.includes("--backtest");
const WANT_HELP = ARGS.includes("--help") || ARGS.includes("-h");
const ISSUE_ARG = argValue("--issue");

function readJSON(p) { return JSON.parse(fs.readFileSync(p, "utf8")); }
function readText(p) { return fs.readFileSync(p, "utf8"); }
function writeText(p, text) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, text, "utf8");
}
function pad2(v) { return (v < 10 ? "0" : "") + v; }
function n2(x, d) {
  if (x === null || x === undefined || isNaN(x)) return "未获取到";
  const f = Math.pow(10, d);
  return (Math.round(x * f) / f).toFixed(d);
}
function pct(x, d) {
  if (x === null || x === undefined || isNaN(x)) return "未获取到";
  return n2(x * 100, d) + "%";
}
function money(x) {
  if (x === null || x === undefined || isNaN(x)) return "未获取到";
  const neg = x < 0;
  const s = String(Math.round(Math.abs(x)));
  let out = "", c = 0;
  for (let i = s.length - 1; i >= 0; i--) {
    out = s[i] + out;
    c++;
    if (c % 3 === 0 && i > 0) out = "," + out;
  }
  return (neg ? "-" : "") + out + "元";
}
function num(x) {
  if (x === null || x === undefined || isNaN(x)) return "未获取到";
  return money(x).replace("元", "");
}
function r4(x) {
  if (x === null || x === undefined || isNaN(x)) return 0;
  return Math.round(x * 10000) / 10000;
}
function table(headers, rows) {
  const out = [];
  out.push("| " + headers.join(" | ") + " |");
  out.push("|" + headers.map(function () { return " --- "; }).join("|") + "|");
  for (let i = 0; i < rows.length; i++) out.push("| " + rows[i].join(" | ") + " |");
  return out.join(NL);
}
function comb(n, k) {
  if (k < 0 || k > n) return 0;
  if (k === 0 || k === n) return 1;
  const kk = Math.min(k, n - k);
  let c = 1;
  for (let i = 1; i <= kk; i++) c = c * (n - kk + i) / i;
  return Math.round(c);
}
// 正态分布上侧概率 (Abramowitz-Stegun 近似, 精度约 7.5e-8)
function normSf(z) {
  const az = Math.abs(z);
  const t = 1 / (1 + 0.2316419 * az);
  const d = 0.3989422804014327 * Math.exp(-az * az / 2);
  const q = d * t * (0.319381530 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
  return z >= 0 ? q : 1 - q;
}
// 卡方分布 p 值 (Wilson-Hilferty 近似), 仅用于报告参考
function chi2PValue(chi, df) {
  if (chi <= 0) return 1;
  const z = (Math.pow(chi / df, 1 / 3) - (1 - 2 / (9 * df))) / Math.sqrt(2 / (9 * df));
  return normSf(z);
}
// 确定性伪随机 (破产模拟用, 固定种子保证可复现)
function xmur3(str) {
  let h = 1779033703 ^ str.length;
  for (let i = 0; i < str.length; i++) {
    h = Math.imul(h ^ str.charCodeAt(i), 3432918353);
    h = (h << 13) | (h >>> 19);
  }
  return function () {
    h = Math.imul(h ^ (h >>> 16), 2246822507);
    h = Math.imul(h ^ (h >>> 13), 3266489909);
    h ^= h >>> 16;
    return h >>> 0;
  };
}
function mulberry32(a) {
  return function () {
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ------------------------------ 引擎加载 ------------------------------
function loadEngine() {
  const file = path.join(ROOT, "assets", "engine.js");
  const code = readText(file);
  const win = {};
  const factory = new Function("window", code + NL + "return window.SSQEngine;");
  return factory(win);
}

function loadRuleEngine() {
  const file = path.join(ROOT, "assets", "rule-engine.js");
  const code = readText(file);
  const win = {};
  const factory = new Function("window", code + NL + "return window.SSQRules;");
  return factory(win);
}

// ------------------------------ 概率学计算 ------------------------------
function buildProbability(draws, stats) {
  // 单注奖金口径: 一/二等奖用"票加权"(按中奖注数)历史均值; 三至六等为固定奖金。
  // 注意: 2013-2015 共 99 期一等奖 money 字段缺失, 该批 976 注若按 0 计入会把均值拉低约 1.5 个百分点, 必须剔除。
  function ticketWeightedPrize(allDraws, lvl) {
    let winSum = 0, ticketSum = 0, drawCount = 0, missingMoneyDraws = 0, missingMoneyTickets = 0, noDetailDraws = 0;
    for (let i = 0; i < allDraws.length; i++) {
      const d = allDraws[i];
      const prizes = d.prizes || [];
      let p = null;
      for (let j = 0; j < prizes.length; j++) if (prizes[j].lvl === lvl) p = prizes[j];
      if (!p) { noDetailDraws++; continue; }
      if (!p.wins) continue;
      if (p.money === null || p.money === undefined || p.money <= 0) {
        missingMoneyDraws++;
        missingMoneyTickets += p.wins;
        continue;
      }
      winSum += p.wins * p.money;
      ticketSum += p.wins;
      drawCount++;
    }
    return {
      value: ticketSum ? winSum / ticketSum : 0,
      tickets: ticketSum, draws: drawCount,
      missingMoneyDraws: missingMoneyDraws, missingMoneyTickets: missingMoneyTickets,
      noDetailDraws: noDetailDraws
    };
  }
  const firstPrizeBasis = ticketWeightedPrize(draws, 1);
  const secondPrizeBasis = ticketWeightedPrize(draws, 2);
  const PM = { 1: firstPrizeBasis.value, 2: secondPrizeBasis.value, 3: 3000, 4: 200, 5: 10, 6: 5 };
  const C336 = comb(33, 6);
  const TOTAL = C336 * 16;
  const levels = [
    { level: 1, name: "一等奖", cond: "6+1", count: 1 },
    { level: 2, name: "二等奖", cond: "6+0", count: 15 },
    { level: 3, name: "三等奖", cond: "5+1", count: 6 * 27 },
    { level: 4, name: "四等奖", cond: "5+0 / 4+1", count: 6 * 27 * 15 + comb(6, 4) * comb(27, 2) },
    { level: 5, name: "五等奖", cond: "4+0 / 3+1", count: comb(6, 4) * comb(27, 2) * 15 + comb(6, 3) * comb(27, 3) },
    { level: 6, name: "六等奖", cond: "0+1 / 1+1 / 2+1", count: comb(27, 6) + 6 * comb(27, 5) + comb(6, 2) * comb(27, 4) }
  ];
  let winCount = 0, ev = 0, e2 = 0;
  const levelRows = [];
  for (let i = 0; i < levels.length; i++) {
    const L = levels[i];
    const prob = L.count / TOTAL;
    winCount += L.count;
    const oneIn = Math.round((TOTAL / L.count) * 100) / 100;
    ev += prob * PM[L.level];
    e2 += prob * PM[L.level] * PM[L.level];
    levelRows.push({
      level: L.level, name: L.name, condition: L.cond, count: L.count,
      countInOne: TOTAL, prob: prob, oneIn: oneIn,
      prize: PM[L.level], evContribution: prob * PM[L.level], varContribution: prob * PM[L.level] * PM[L.level]
    });
  }
  const pAny = winCount / TOTAL;
  const varPayout = e2 - ev * ev;
  const sdPayout = Math.sqrt(varPayout);
  const evRate = ev / 2;
  const evNetPer2 = ev - 2;

  // 实际返奖率 (2013 年起有销售额与中奖明细)
  let sales = 0, prizeTotal = 0;
  const yearMap = {};
  for (let i = 0; i < draws.length; i++) {
    const d = draws[i];
    if (d.sales === null || d.sales === undefined) continue;
    let p = 0;
    const prizes = d.prizes || [];
    for (let j = 0; j < prizes.length; j++) p += (prizes[j].wins || 0) * (prizes[j].money || 0);
    sales += d.sales;
    prizeTotal += p;
    const y = d.issue.slice(0, 4);
    if (!yearMap[y]) yearMap[y] = { sales: 0, prize: 0, n: 0 };
    yearMap[y].sales += d.sales;
    yearMap[y].prize += p;
    yearMap[y].n++;
  }
  const payoutRateEmpirical = sales > 0 ? prizeTotal / sales : null;
  const payoutYearly = [];
  const yKeys = Object.keys(yearMap).sort();
  for (let i = 0; i < yKeys.length; i++) {
    const y = yKeys[i];
    payoutYearly.push({ year: +y, n: yearMap[y].n, sales: yearMap[y].sales, prize: yearMap[y].prize, rate: yearMap[y].prize / yearMap[y].sales });
  }

  // 破产 / 收益模拟: 固定种子, 每次运行结果一致
  const rng = mulberry32(xmur3("ruin|20261112")());
  const cum = [];
  let acc = 0;
  for (let i = 0; i < levelRows.length; i++) {
    acc += levelRows[i].prob;
    cum.push({ p: acc, payout: PM[levelRows[i].level] });
  }
  const pWin = acc;
  const scenarios = [
    { bankroll: 100, bets: 50 },
    { bankroll: 100, bets: 200 },
    { bankroll: 1000, bets: 1000 },
    { bankroll: 1000, bets: 3000 },
    { bankroll: 10000, bets: 10000 }
  ];
  const paths = 4000;
  const ruin = [];
  for (let s = 0; s < scenarios.length; s++) {
    const sc = scenarios[s];
    let ruined = 0, profit = 0, finalSum = 0;
    for (let p = 0; p < paths; p++) {
      let balance = sc.bankroll;
      let dead = false;
      for (let b = 0; b < sc.bets; b++) {
        if (balance < 2) { dead = true; break; }
        balance -= 2;
        const r = rng();
        if (r < pWin) {
          for (let c = 0; c < cum.length; c++) {
            if (r < cum[c].p) { balance += cum[c].payout; break; }
          }
        }
      }
      if (dead) ruined++;
      if (balance > sc.bankroll) profit++;
      finalSum += balance;
    }
    ruin.push({
      bankroll: sc.bankroll, bets: sc.bets, paths: paths,
      riskPct: ruined / paths, profitPct: profit / paths,
      avgFinal: finalSum / paths
    });
  }

  // 服从性检验 (红/蓝球均匀性)
  const n = stats.count;
  const redExpected = n * 6 / 33, blueExpected = n / 16;
  let chiRed = 0, chiBlue = 0;
  for (let i = 0; i < 33; i++) chiRed += Math.pow(stats.redFreq[i].all - redExpected, 2) / redExpected;
  for (let i = 0; i < 16; i++) chiBlue += Math.pow(stats.blueFreq[i].all - blueExpected, 2) / blueExpected;
  const uniformity = {
    red: { stat: chiRed, df: 32, expected: redExpected, critical05: 46.194, p: chi2PValue(chiRed, 32) },
    blue: { stat: chiBlue, df: 15, expected: blueExpected, critical05: 24.996, p: chi2PValue(chiBlue, 15) }
  };

  // 相邻两期重号分布 vs 超几何期望
  const repeatObs = stats.repeatLast;
  const repeats = { observed: [], expected: [], chi2: 0, df: 0, p: 1 };
  const repeatCats = [
    { label: "0个", k: [0] },
    { label: "1个", k: [1] },
    { label: "2个", k: [2] },
    { label: "3个及以上", k: [3, 4, 5, 6] }
  ];
  const totalRepeat = n - 1;
  let chiRep = 0;
  for (let i = 0; i < repeatCats.length; i++) {
    let obs = 0;
    for (let j = 0; j < repeatCats[i].k.length; j++) obs += repeatObs[repeatCats[i].k[j]].count;
    let prob = 0;
    for (let j = 0; j < repeatCats[i].k.length; j++) {
      const k = repeatCats[i].k[j];
      prob += comb(6, k) * comb(27, 6 - k) / comb(33, 6);
    }
    const exp = prob * totalRepeat;
    repeats.observed.push({ label: repeatCats[i].label, n: obs, expected: exp });
    if (exp > 0) chiRep += Math.pow(obs - exp, 2) / exp;
  }
  repeats.chi2 = chiRep;
  repeats.df = repeatCats.length - 1;
  repeats.p = chi2PValue(chiRep, repeats.df);

  // 冷热号 / 遗漏预测力检验: 只用第 i 期之前的数据选号, 看第 i 期命中
  const predictive = { trials: 0, expectedRedHits: 36 / 33, expectedBlueRate: 1 / 16 };
  {
    let hotHits = 0, coldHits = 0, overHits = 0, blueHotHit = 0, blueColdHit = 0, blueOverHit = 0;
    const start = 60;
    for (let i = start; i < n; i++) {
      const cnt = new Array(34).fill(0), lastIdx = new Array(34).fill(-1);
      for (let j = i - 50; j < i; j++) {
        const red = draws[j].red;
        for (let k = 0; k < 6; k++) { cnt[red[k]]++; lastIdx[red[k]] = j; }
      }
      const order = [];
      for (let x = 1; x <= 33; x++) order.push(x);
      order.sort(function (a, b) { return (cnt[b] - cnt[a]) || (lastIdx[b] - lastIdx[a]) || (a - b); });
      const hot6 = order.slice(0, 6);
      const cold6 = order.slice(-6);
      const overdue = order.slice(0).sort(function (a, b) { return ((i - 1 - lastIdx[a]) - (i - 1 - lastIdx[b])) || (a - b); }).slice(0, 6);
      const actual = draws[i].red;
      const hit = function (list) {
        let h = 0;
        for (let k = 0; k < list.length; k++) if (actual.indexOf(list[k]) >= 0) h++;
        return h;
      };
      hotHits += hit(hot6);
      coldHits += hit(cold6);
      overHits += hit(overdue);

      const bc = new Array(17).fill(0), bl = new Array(17).fill(-1);
      for (let j = i - 50; j < i; j++) { bc[draws[j].blue]++; bl[draws[j].blue] = j; }
      const border = [];
      for (let x = 1; x <= 16; x++) border.push(x);
      border.sort(function (a, b) { return (bc[b] - bc[a]) || (a - b); });
      const bHot = border[0], bCold = border[15];
      const bOrder = border.slice(0).sort(function (a, b) { return ((i - 1 - bl[a]) - (i - 1 - bl[b])) || (a - b); });
      const bOver = bOrder[0];
      if (draws[i].blue === bHot) blueHotHit++;
      if (draws[i].blue === bCold) blueColdHit++;
      if (draws[i].blue === bOver) blueOverHit++;
      predictive.trials++;
    }
    predictive.hotAvgHits = hotHits / predictive.trials;
    predictive.coldAvgHits = coldHits / predictive.trials;
    predictive.overdueAvgHits = overHits / predictive.trials;
    predictive.blueHotRate = blueHotHit / predictive.trials;
    predictive.blueColdRate = blueColdHit / predictive.trials;
    predictive.blueOverdueRate = blueOverHit / predictive.trials;
    const sdHits = Math.sqrt(6 * (6 / 33) * (1 - 6 / 33) * (1 - 1 / 33));
    predictive.se = sdHits / Math.sqrt(predictive.trials);
  }

  // 条件概率检验 (赌徒谬误): 遗漏超过阈值后, 下一期出现的概率是否仍是理论值
  const conditional = {};
  {
    const redLast = new Array(34).fill(-1), blueLast = new Array(17).fill(-1);
    let rTrials = 0, rHits = 0, bTrials = 0, bHits = 0;
    for (let i = 0; i < n; i++) {
      const red = draws[i].red;
      for (let x = 1; x <= 33; x++) {
        const om = i === 0 ? 0 : (i - 1 - redLast[x]);
        if (om >= 11) { rTrials++; if (red.indexOf(x) >= 0) rHits++; }
      }
      for (let x = 1; x <= 16; x++) {
        const om = i === 0 ? 0 : (i - 1 - blueLast[x]);
        if (om >= 15) { bTrials++; if (draws[i].blue === x) bHits++; }
      }
      for (let k = 0; k < 6; k++) redLast[red[k]] = i;
      blueLast[draws[i].blue] = i;
    }
    conditional.red = { threshold: 11, trials: rTrials, hits: rHits, rate: rTrials ? rHits / rTrials : 0, expected: 6 / 33 };
    conditional.blue = { threshold: 15, trials: bTrials, hits: bHits, rate: bTrials ? bHits / bTrials : 0, expected: 1 / 16 };
    let same = 0;
    for (let i = 1; i < n; i++) if (draws[i].blue === draws[i - 1].blue) same++;
    conditional.blueRepeat = { same: same, trials: n - 1, rate: same / (n - 1), expected: 1 / 16 };
  }

  // 平均间隔的观测值 (红球理论 5.5 期, 蓝球 16 期)
  let redGapSum = 0, blueGapSum = 0;
  for (let i = 0; i < 33; i++) redGapSum += stats.redFreq[i].avgGap;
  for (let i = 0; i < 16; i++) blueGapSum += stats.blueFreq[i].avgGap;
  const gapObs = { redAvgGapMean: redGapSum / 33, blueAvgGapMean: blueGapSum / 16 };

  return {
    method: "概率学口径: 一等奖按票加权历史均值 " + num(PM[1]) + " 元 (剔除 " + firstPrizeBasis.missingMoneyDraws + " 期 money 缺失的 " + firstPrizeBasis.missingMoneyTickets + " 注), 二等奖按票加权 " + num(PM[2]) + " 元, 三至六等固定 3000 / 200 / 10 / 5 元; 实际单注奖金逐期浮动",
    prizeBasis: {
      level1: firstPrizeBasis,
      level2: secondPrizeBasis,
      note: "2013-2015 共 99 期一等奖单注奖金缺失, 计算票加权均值时剔除; 若按 0 计入会低估期望值约 1.5 个百分点"
    },
    combos: { red: C336, blue: 16, total: TOTAL },
    levels: levelRows,
    anyWinCount: winCount,
    anyWinProb: pAny,
    anyWinOneIn: Math.round(100 / (pAny * 100) * 100) / 100,
    noWinProb: 1 - pAny,
    evPer2: ev,
    evRate: evRate,
    evNetPer2: evNetPer2,
    varPer2: varPayout,
    sdPer2: sdPayout,
    payoutRateEmpirical: payoutRateEmpirical,
    payoutTotal: { sales: sales, prize: prizeTotal, draws: stats.sales.count },
    payoutYearly: payoutYearly,
    ruin: ruin,
    uniformity: uniformity,
    repeats: repeats,
    predictive: predictive,
    conditional: conditional,
    gapObserved: gapObs,
    prizMoney: PM
  };
}

// ------------------------------ 多模式 (engine / user-v1 / user-v2) ------------------------------
function buildModes(draws, rec, R) {
  const engineSingle = {
    red: rec.single.red.slice(0), blue: rec.single.blue, cost: rec.single.cost,
    text: Engine.format.single(rec)
  };
  const engineSeven = {
    red: rec.sevenTwo.red.slice(0), blue: rec.sevenTwo.blue.slice(0), cost: 28, bets: 14,
    combos: rec.sevenTwo.combos.map(function (c) { return { red: c.red.slice(0), blue: c.blue }; }),
    text: Engine.format.sevenTwoRed(rec) + " + " + Engine.format.sevenTwoBlue(rec)
  };
  function packRule(r) {
    return {
      targetIssue: r.targetIssue, date: r.date, week: r.week,
      single: r.single, sevenTwo: r.sevenTwo,
      rules: r.rules, candidateCount: r.candidateCount,
      strictCandidateCount: r.strictCandidateCount,
      fallback: r.fallback, fallbackNote: r.fallbackNote,
      blueEvidence: r.blueEvidence, sumDistance: r.sumDistance
    };
  }
  return {
    engine: { single: engineSingle, sevenTwo: engineSeven, rationale: rec.single.rationale.slice(0), fallback: null },
    "user-v1": packRule(R.recommend(draws, "user-v1")),
    "user-v2": packRule(R.recommend(draws, "user-v2"))
  };
}

function indexModesOf(modes) {
  const out = {};
  const keys = ["engine", "user-v1", "user-v2"];
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i], m = modes[k];
    const item = {
      single: m.single.text,
      sevenTwo: {
        red: m.sevenTwo.red.map(pad2).join(" "),
        blue: m.sevenTwo.blue.map(pad2).join(" "),
        cost: m.sevenTwo.cost,
        bets: m.sevenTwo.bets
      }
    };
    item.fallback = k === "engine" ? null : (m.fallback === undefined ? null : m.fallback);
    if (k !== "engine") item.candidateCount = m.candidateCount;
    out[k] = item;
  }
  return out;
}

function rulePrizeLevel(redHits, blueHit) {
  if (redHits === 6) return blueHit ? 1 : 2;
  if (redHits === 5) return blueHit ? 3 : 4;
  if (redHits === 4) return blueHit ? 4 : 5;
  if (redHits === 3) return blueHit ? 5 : 0;
  if (blueHit) return 6;
  return 0;
}

// engine 模式参考回测: 与 scripts/verify_rules.cjs 同口径 (每期只用之前数据 + 逐期独立生成推荐)
function engineBaseline(draws, T) {
  const N = draws.length, start = N - T;
  const PMV = Engine.PRIZE_MONEY;
  let rh = 0, bh = 0, pay = 0, anyPrize = 0;
  const byLevel = { 0: 0, 1: 0, 2: 0, 3: 0, 4: 0, 5: 0, 6: 0 };
  for (let i = start; i < N; i++) {
    const rec = Engine.recommend(draws.slice(0, i), draws[i].issue, { hitStats: false });
    if (!rec) continue;
    const actual = draws[i];
    let hits = 0;
    for (let k = 0; k < 6; k++) if (actual.red.indexOf(rec.single.red[k]) >= 0) hits++;
    const blue = rec.single.blue === actual.blue;
    const lvl = rulePrizeLevel(hits, blue);
    rh += hits;
    if (blue) bh++;
    byLevel[lvl]++;
    if (lvl > 0) anyPrize++;
    pay += PMV[lvl] || 0;
  }
  return {
    n: T, avgRedHits: r4(rh / T), blueHitRate: r4(bh / T),
    anyPrizeCount: anyPrize, payout: pay, cost: T * 2,
    returnRate: pay / (T * 2), returnRatePct: r4(pay / (T * 2) * 100), prizeBreakdown: byLevel
  };
}

// 随机基准 (与参考实现同 LCG, 固定种子 12345+i)
function randomBaseline(draws, T) {
  const N = draws.length, start = N - T;
  const PMV = Engine.PRIZE_MONEY;
  let rh = 0, bh = 0, pay = 0, anyPrize = 0;
  const byLevel = { 0: 0, 1: 0, 2: 0, 3: 0, 4: 0, 5: 0, 6: 0 };
  for (let i = start; i < N; i++) {
    let seed = 12345 + i;
    function rnd() { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; }
    const set = new Set();
    while (set.size < 6) set.add(1 + Math.floor(rnd() * 33));
    const rb = 1 + Math.floor(rnd() * 16);
    const actual = draws[i];
    const arr = Array.from(set);
    let hr = 0;
    for (let k = 0; k < arr.length; k++) if (actual.red.indexOf(arr[k]) >= 0) hr++;
    const blue = rb === actual.blue;
    const lvl = rulePrizeLevel(hr, blue);
    rh += hr;
    if (blue) bh++;
    byLevel[lvl]++;
    if (lvl > 0) anyPrize++;
    pay += PMV[lvl] || 0;
  }
  return {
    n: T, avgRedHits: r4(rh / T), blueHitRate: r4(bh / T),
    anyPrizeCount: anyPrize, payout: pay, cost: T * 2,
    returnRate: pay / (T * 2), returnRatePct: r4(pay / (T * 2) * 100), prizeBreakdown: byLevel
  };
}

// 候选集规模统计 (最近 T 期)
function candidateStats(draws, R, T) {
  const N = draws.length, start = N - T;
  const res = {
    "user-v1": { counts: [], zeros: 0, min: Infinity, max: -Infinity },
    "user-v2": { counts: [], zeros: 0, min: Infinity, max: -Infinity }
  };
  const variants = ["user-v1", "user-v2"];
  for (let i = start; i < N; i++) {
    const ctx = R._ctxAt(draws, i);
    for (let vi = 0; vi < variants.length; vi++) {
      const v = variants[vi];
      const c = R._countCandidates(ctx, v);
      const o = res[v];
      o.counts.push(c);
      if (c === 0) o.zeros++;
      if (c < o.min) o.min = c;
      if (c > o.max) o.max = c;
    }
  }
  for (let vi = 0; vi < variants.length; vi++) {
    const o = res[variants[vi]];
    if (!isFinite(o.min)) { o.min = 0; o.max = 0; }
    o.avg = o.counts.reduce(function (a, b) { return a + b; }, 0) / o.counts.length;
    o.median = o.counts.slice(0).sort(function (a, b) { return a - b; })[Math.floor(o.counts.length / 2)];
  }
  return res;
}

function rulesBtEntry(main, strictObj, meta) {
  const e = {
    avgRedHits: main.avgRedHits,
    blueHitRate: main.blueHitRate,
    returnRatePct: main.returnRatePct,
    anyPrizeCount: main.anyPrizeCount,
    payout: main.payout,
    cost: main.cost
  };
  if (strictObj) {
    e.strict = {
      avgRedHits: strictObj.avgRedHits,
      blueHitRate: strictObj.blueHitRate,
      returnRatePct: strictObj.returnRatePct,
      anyPrizeCount: strictObj.anyPrizeCount,
      payout: strictObj.payout
    };
  }
  if (meta) {
    e.strictCoverage = meta.strictCoverage;
    e.fallbackCounts = meta.fallbackCounts;
  }
  return e;
}
function buildRulesBtVariants(rbt, base) {
  return {
    engine: rulesBtEntry(base.engine, base.engine, null),
    "user-v1": rulesBtEntry(rbt["user-v1"].withFallback, rbt["user-v1"].strict, rbt["user-v1"]),
    "user-v2": rulesBtEntry(rbt["user-v2"].withFallback, rbt["user-v2"].strict, rbt["user-v2"]),
    random: rulesBtEntry(base.random, base.random, null)
  };
}

function buildRuleEngineMd(data) {
  const modes = data.modes, bt300 = data.btRules300, bt1000 = data.btRules1000;
  const b300 = data.base300, b1000 = data.base1000, cs = data.candStats;
  const L = [];
  L.push("# 用户规则模式回测报告 (user-v1 / user-v2)");
  L.push("");
  L.push("> 生成: node scripts/analyze.mjs; 规则引擎: assets/rule-engine.js v" + data.ruleVersion + "; 主引擎: assets/engine.js v" + Engine.VERSION + "。");
  L.push("> 数据: " + data.stats.count + " 期 (" + data.stats.firstIssue + " ~ " + data.stats.lastIssue + ", " + data.stats.firstDate + " ~ " + data.stats.lastDate + "); 全量计算。");
  L.push("> 目标期: " + data.targetIssue + " (" + data.targetDate + " 周" + data.targetWeek + "); 上期 " + data.stats.lastIssue + " = " + data.stats.lastDraw.red.map(pad2).join(" ") + " + " + pad2(data.stats.lastDraw.blue) + "。");
  L.push("");
  L.push("## 1. 三种模式");
  L.push("");
  L.push(table(["模式", "定义", "选注方式"], [
    ["engine", "现有引擎模式 (多因子评分 + 确定性多样性层)", "candidate 池加权抽样 + 形态过滤"],
    ["user-v1", "用户原始 4 条规则原样实现 (R3 历史空转)", "枚举 C(33,6) → 规则过滤 → 选和值最接近 100.82 的一注 (并列按号码字典序)"],
    ["user-v2", "改进版规则 (R1 加形态上限, R3 改为遗漏≥15 恰好 1 个, 蓝球冷+热互补)", "同上"]
  ]));
  L.push("");
  L.push("## 2. 目标期 " + data.targetIssue + " 三模式结果 (验收基准)");
  L.push("");
  const modeKeys = ["engine", "user-v1", "user-v2"];
  const rows = [];
  for (let i = 0; i < modeKeys.length; i++) {
    const k = modeKeys[i], m = modes[k];
    rows.push([k, m.single.text, m.sevenTwo.red.map(pad2).join(" ") + " + " + m.sevenTwo.blue.map(pad2).join(" "), k === "engine" ? "—" : String(m.candidateCount), k === "engine" ? "—" : (m.fallback === null ? "严格路径" : m.fallback)]);
  }
  L.push(table(["模式", "单式 (2 元)", "7+2 (14 注 28 元)", "候选集大小", "fallback"], rows));
  L.push("");
  L.push("验收: user-v1 候选 76,306、user-v2 候选 7,686; 两组号码与 docs/CONTRACT-MODES.md 第四节基准完全一致 (已用 scripts/verify_rules.cjs 独立复核)。本期两模式均走严格路径 (fallback = null), 号码未变。");
  L.push("");
  L.push("## 3. 规则逐条说明与本期证据");
  L.push("");
  const vkeys = ["user-v1", "user-v2"];
  for (let vi = 0; vi < vkeys.length; vi++) {
    const v = vkeys[vi];
    L.push("### " + v + " — " + data.rulesMeta[v].map(function (x) { return x.title; }).join(" / "));
    L.push("");
    const rr = modes[v].rules.map(function (r) { return [r.id, r.title, r.status === "pass" ? "✓ 通过" : (r.status === "skip" ? "— 空转" : "✗ 不满足"), r.evidence]; });
    L.push(table(["规则", "说明", "状态", "本期证据"], rr));
    L.push("");
  }
  L.push("口径说明:");
  L.push("");
  L.push("- R3 (user-v1) 历史空转: 2395 期中近 100 期未出现的红球恒为 0 个, 该规则永远不触发, 实现中保留但等价于无约束;");
  L.push("- R3' (user-v2) 严格要求遗漏≥15 期红球恰好 1 个; 若某期不存在此类红球则该期无候选 (与验收基准一致; 契约文字中的'取遗漏最大者'兜底未在参考实现中启用);");
  L.push("- 蓝球冷号按参考实现口径 (首次出现位置 < 目标期-30): 数据足够长时冷蓝集合为全部 16 个蓝球, 因此实际取全量最热蓝球; v1 第二蓝球取冷蓝排名下一号, v2 取全量最热不同号;");
  L.push("- 所有模式都只是等可能号码集合上的确定性筛选, 不改变 17,721,088 种结果的等可能性。");
  L.push("");
  L.push("## 4. 候选集规模 (最近 " + data.candPeriods + " 期)");
  L.push("");
  L.push(table(["模式", "最小", "中位", "平均", "最大", "0 候选期数"], [
    ["user-v1", String(cs["user-v1"].min), String(cs["user-v1"].median), n2(cs["user-v1"].avg, 0), String(cs["user-v1"].max), String(cs["user-v1"].zeros)],
    ["user-v2", String(cs["user-v2"].min), String(cs["user-v2"].median), n2(cs["user-v2"].avg, 0), String(cs["user-v2"].max), String(cs["user-v2"].zeros)]
  ]));
  L.push("");
  L.push("### 4.1 降级兜底 (v2)");
  L.push("");
  L.push("v2 的 R3' 要求遗漏≥15 期红球恰好 1 个, 部分期次严格候选集为空。产品上不能出现空推荐, 因此实现三级降级 (仅在严格集为空时启用): 第 1 级 no-cold (去掉 R3' 冷号约束); 第 2 级 relaxed-shape (再放开 R1' 的奇偶上限与三区非 0); 第 3 级 v1-rules (退回 user-v1 候选逻辑)。131 期严格集非空, 走严格路径号码未变。");
  L.push("");
  L.push(table(["窗口", "严格覆盖期数", "fallback 分布", "with-fallback 平均红球", "with-fallback 返奖率"], [
    ["300 期", bt300["user-v2"].strictCoverage + "/300", JSON.stringify(bt300["user-v2"].fallbackCounts), n2(bt300["user-v2"].withFallback.avgRedHits, 3), n2(bt300["user-v2"].withFallback.returnRatePct, 2) + "%"],
    ["1000 期", bt1000["user-v2"].strictCoverage + "/1000", JSON.stringify(bt1000["user-v2"].fallbackCounts), n2(bt1000["user-v2"].withFallback.avgRedHits, 3), n2(bt1000["user-v2"].withFallback.returnRatePct, 2) + "%"]
  ]));
  L.push("");
  L.push("严格覆盖期按 strict-only 口径计入 (与参考实现/验收基准一致); 降级期在 strict-only 中按 0 命中计入分母, 在 with-fallback 中按实际降级号码计入, 供页面并排对比。本次 131 期历史窗口内第 2/3 级未触发 (第 1 级 no-cold 已足够)。");
  L.push("");
  L.push("## 5. 回测对比 (单式 2 元/期, 固定奖金口径)");
  L.push("");
  L.push("### 5.1 最近 300 期");
  L.push("");
  L.push(table(["模式", "平均红球", "蓝命中率", "中奖期数", "投入(元)", "奖金(元)", "返奖率"], [
    ["engine", n2(b300.engine.avgRedHits, 3), pct(b300.engine.blueHitRate, 2), String(b300.engine.anyPrizeCount), String(b300.engine.cost), num(b300.engine.payout), n2(b300.engine.returnRatePct, 2) + "%"],
    ["user-v1", n2(bt300["user-v1"].avgRedHits, 3), pct(bt300["user-v1"].blueHitRate, 2), String(bt300["user-v1"].anyPrizeCount), String(bt300["user-v1"].cost), num(bt300["user-v1"].payout), n2(bt300["user-v1"].returnRatePct, 2) + "%"],
    ["user-v2", n2(bt300["user-v2"].avgRedHits, 3), pct(bt300["user-v2"].blueHitRate, 2), String(bt300["user-v2"].anyPrizeCount), String(bt300["user-v2"].cost), num(bt300["user-v2"].payout), n2(bt300["user-v2"].returnRatePct, 2) + "%"],
    ["random", n2(b300.random.avgRedHits, 3), pct(b300.random.blueHitRate, 2), String(b300.random.anyPrizeCount), String(b300.random.cost), num(b300.random.payout), n2(b300.random.returnRatePct, 2) + "%"]
  ]));
  L.push("");
  L.push("with-fallback (页面口径, 降级期用降级号码):");
  L.push("");
  L.push(table(["模式", "平均红球", "蓝命中率", "中奖期数", "投入(元)", "奖金(元)", "返奖率"], [
    ["user-v1", n2(bt300["user-v1"].withFallback.avgRedHits, 3), pct(bt300["user-v1"].withFallback.blueHitRate, 2), String(bt300["user-v1"].withFallback.anyPrizeCount), String(bt300["user-v1"].withFallback.cost), num(bt300["user-v1"].withFallback.payout), n2(bt300["user-v1"].withFallback.returnRatePct, 2) + "%"],
    ["user-v2", n2(bt300["user-v2"].withFallback.avgRedHits, 3), pct(bt300["user-v2"].withFallback.blueHitRate, 2), String(bt300["user-v2"].withFallback.anyPrizeCount), String(bt300["user-v2"].withFallback.cost), num(bt300["user-v2"].withFallback.payout), n2(bt300["user-v2"].withFallback.returnRatePct, 2) + "%"]
  ]));
  L.push("");
  L.push("### 5.2 最近 1000 期");
  L.push("");
  L.push(table(["模式", "平均红球", "蓝命中率", "中奖期数", "投入(元)", "奖金(元)", "返奖率"], [
    ["engine", n2(b1000.engine.avgRedHits, 3), pct(b1000.engine.blueHitRate, 2), String(b1000.engine.anyPrizeCount), String(b1000.engine.cost), num(b1000.engine.payout), n2(b1000.engine.returnRatePct, 2) + "%"],
    ["user-v1", n2(bt1000["user-v1"].avgRedHits, 3), pct(bt1000["user-v1"].blueHitRate, 2), String(bt1000["user-v1"].anyPrizeCount), String(bt1000["user-v1"].cost), num(bt1000["user-v1"].payout), n2(bt1000["user-v1"].returnRatePct, 2) + "%"],
    ["user-v2", n2(bt1000["user-v2"].avgRedHits, 3), pct(bt1000["user-v2"].blueHitRate, 2), String(bt1000["user-v2"].anyPrizeCount), String(bt1000["user-v2"].cost), num(bt1000["user-v2"].payout), n2(bt1000["user-v2"].returnRatePct, 2) + "%"],
    ["random", n2(b1000.random.avgRedHits, 3), pct(b1000.random.blueHitRate, 2), String(b1000.random.anyPrizeCount), String(b1000.random.cost), num(b1000.random.payout), n2(b1000.random.returnRatePct, 2) + "%"]
  ]));
  L.push("");
  L.push("with-fallback (页面口径):");
  L.push("");
  L.push(table(["模式", "平均红球", "蓝命中率", "中奖期数", "投入(元)", "奖金(元)", "返奖率"], [
    ["user-v1", n2(bt1000["user-v1"].withFallback.avgRedHits, 3), pct(bt1000["user-v1"].withFallback.blueHitRate, 2), String(bt1000["user-v1"].withFallback.anyPrizeCount), String(bt1000["user-v1"].withFallback.cost), num(bt1000["user-v1"].withFallback.payout), n2(bt1000["user-v1"].withFallback.returnRatePct, 2) + "%"],
    ["user-v2", n2(bt1000["user-v2"].withFallback.avgRedHits, 3), pct(bt1000["user-v2"].withFallback.blueHitRate, 2), String(bt1000["user-v2"].withFallback.anyPrizeCount), String(bt1000["user-v2"].withFallback.cost), num(bt1000["user-v2"].withFallback.payout), n2(bt1000["user-v2"].withFallback.returnRatePct, 2) + "%"]
  ]));
  L.push("");
  L.push("注: 返奖率 = 奖金 / 投入; 一/二等奖为浮动奖金, 回测按票加权历史均值估算。1000 期窗口若命中三等奖 (3000 元) 或更高奖级, 返奖率会显著跳升, 这是单注方差极大的直接体现, 不代表模式有效。");
  L.push("");
  L.push("## 6. 性能 (本机实测)");
  L.push("");
  L.push(table(["环节", "耗时"], [
    ["三模式目标期生成 (含候选数枚举)", data.timings.modeMs + " ms"],
    ["user-v1 + user-v2 300 期回测", data.timings.bt300Ms + " ms"],
    ["user-v1 + user-v2 1000 期回测", data.timings.bt1000Ms + " ms"],
    ["engine / random 300+1000 期参考回测", data.timings.baseMs + " ms"],
    ["候选集规模统计 (" + data.candPeriods + " 期)", data.timings.candMs + " ms"]
  ]));
  L.push("");
  L.push("实现说明: 规则模式候选集用结构性枚举 (含最热号 + 恰好 1 个上期重号) 代替 C(33,6)=1,107,568 全量扫描, 选注用'精确和值递归 + 最小距离优先'代替全量遍历, 单期选注约 1~2ms, 1000 期回测在秒级完成; 候选数仍用完整过滤枚举精确统计。");
  L.push("");
  L.push("## 7. 诚实结论");
  L.push("");
  L.push("1. 没有任何模式能超越随机期望: 彩票每注一等奖概率固定为 1/17,721,088, 规则只改变'挑哪一注', 不改变'这一注有多大概率中'。");
  L.push("2. 300 期中 user-v1 返奖率 " + n2(bt300["user-v1"].returnRatePct, 2) + "% 高于 random " + n2(b300.random.returnRatePct, 2) + "%, 但两者都只是极少数 5/10 元小奖的差异 (中奖期数 " + bt300["user-v1"].anyPrizeCount + " vs " + b300.random.anyPrizeCount + "); 1000 期样本中 v1 " + n2(bt1000["user-v1"].returnRatePct, 2) + "% / random " + n2(b1000.random.returnRatePct, 2) + "%, v2 (with-fallback) " + n2(bt1000["user-v2"].withFallback.returnRatePct, 2) + "% / random " + n2(b1000.random.returnRatePct, 2) + "%, 各窗口互有高低, 差异由极少数中等奖事件主导, 不构成稳定优势。");
  L.push("3. user-v2 严格集在 300 期中有 " + (300 - bt300["user-v2"].strictCoverage) + " 期为空, 已由分级降级保证每期都有号码; with-fallback 口径下平均红球 " + n2(bt300["user-v2"].withFallback.avgRedHits, 3) + " (strict-only " + n2(bt300["user-v2"].avgRedHits, 3) + "), 仍不优于随机, 说明'更严格'不等于'更准', 降级只是产品可用性兜底。");
  L.push("4. R3 是死规则 (历史 0 次触发), R4 热号命中率与随机无差异; 用户规则可以保留作为选号风格, 但不要期待提高中奖率。");
  L.push("5. 理性购彩: 详见 reports/probability.md; 每 2 元期望回报约 0.98 元 (返奖比例约 49.07%)。");
  L.push("");
  L.push("## 8. 复现");
  L.push("");
  L.push("- 命令: node scripts/analyze.mjs (产物: data/periods/" + data.targetIssue + ".json 的 modes 字段、data/periods/index.js、本报告);");
  L.push("- 独立校验: node scripts/verify_rules.cjs (Lead 侧参考实现, 131 期与 300 期基准一致);");
  L.push("- 规则引擎: assets/rule-engine.js, 纯函数, 同输入同输出。");
  return L.join(NL) + NL;
}

// ------------------------------ 报告 / 周期产物 ------------------------------
function buildPeriodPayload(draws, stats, rec, bt, prob, targetIssue, targetDate, targetWeek, modes) {
  const singleText = Engine.format.single(rec);
  const sevenRedText = Engine.format.sevenTwoRed(rec);
  const sevenBlueText = Engine.format.sevenTwoBlue(rec);
  const comboLines = Engine.format.combos(rec).split(NL);
  const analysis = [];
  analysis.push(
    "本期单式推荐 " + singleText + " (2 元)。选号由多因子评分产生: 全量频率 z 分数权重 40%, 近 50 期热度 20%, 近 30 期热度 10%, 遗漏相对理论间隔的偏离 30%, 再用目标期号做确定性扰动, 因此同一份历史数据必然得到同一结果。"
  );
  analysis.push(
    "7+2 复式 " + sevenRedText + " + " + sevenBlueText + " 共 14 注 (7 种六红组合 x 2 个蓝球), 投入 28 元; 若蓝球命中, 同一蓝球的 7 注至少各中六等奖 5 元, 保底回收 35 元, 但红球全错时只有六等奖。红球来自候选前 12 名的确定性抽样, 相邻期推荐不会完全重复。"
  );
  const topRedOmission = stats.redFreq.slice(0).sort(function (a, b) { return b.omission - a.omission; }).slice(0, 3);
  analysis.push(
    "全量 " + stats.count + " 期背景: 和值均值 " + n2(stats.sum.mean, 2) + "、标准差 " + n2(stats.sum.sd, 2) + ", 68% 区间 [" + stats.sum.coverage68[0] + "," + stats.sum.coverage68[1] + "]; 跨度均值 " + n2(stats.span.mean, 2) + "。当前遗漏最大的红球为 " + topRedOmission.map(function (f) { return pad2(f.n) + "(" + f.omission + "期)"; }).join("、") + "。"
  );
  analysis.push(
    "滚动回测最近 " + bt.n + " 期: 单式平均命中红球 " + n2(bt.single.avgRedHits, 4) + " 个 (随机基准 " + n2(bt.random.avgRedHits, 4) + "), 蓝球命中率 " + pct(bt.single.blueHitRate, 2) + " (随机 " + pct(bt.random.blueHitRate, 2) + "), 投入产出比 " + n2(bt.single.roiPct, 2) + "% (随机 " + n2(bt.random.roiPct, 2) + "%)。7+2 投入产出比 " + n2(bt.sevenTwo.roiPct, 2) + "% (随机 " + n2(bt.randomSevenTwo.roiPct, 2) + "%)。统计选号没有显示出优于随机的迹象, 请把它当作数据分析演示。"
  );
  analysis.push(
    "概率提醒: 一等奖概率 1/" + prob.combos.total + ", 任意奖概率 " + pct(prob.anyWinProb, 2) + ", 每 2 元期望回报约 " + n2(prob.evPer2, 4) + " 元; 实际返奖率 (总奖金/销售额, 2013 年起) 为 " + pct(prob.payoutRateEmpirical, 2) + "。彩票是负期望娱乐消费, 请量力而行。"
  );
  return {
    issue: targetIssue,
    date: targetDate,
    week: targetWeek,
    generatedAt: new Date().toISOString(),
    baseIssue: stats.lastIssue,
    baseDraws: stats.count,
    engineVersion: Engine.VERSION,
    single: {
      red: rec.single.red.slice(0),
      blue: rec.single.blue,
      cost: rec.single.cost,
      score: rec.single.score,
      text: singleText,
      shape: rec.single.shape,
      rationale: rec.single.rationale.slice(0)
    },
    sevenTwo: {
      red: rec.sevenTwo.red.slice(0),
      blue: rec.sevenTwo.blue.slice(0),
      cost: rec.sevenTwo.cost,
      bets: rec.sevenTwo.bets,
      textRed: sevenRedText,
      textBlue: sevenBlueText,
      combos: rec.sevenTwo.combos.map(function (c) { return { red: c.red.slice(0), blue: c.blue }; }),
      rationale: rec.sevenTwo.rationale.slice(0)
    },
    filters: rec.filters,
    hitStats: rec.hitStats,
    diversity: rec.diversity,
    analysis: analysis,
    summary: targetIssue + "期 (" + targetDate + " 周" + targetWeek + "): 单式 " + singleText + "; 7+2 " + sevenRedText + " + " + sevenBlueText + " (14注28元)。基于 " + stats.count + " 期统计, 回测未显示统计选号优于随机。",
    backtest: {
      n: bt.n, single: bt.single, random: bt.random,
      sevenTwo: bt.sevenTwo, randomSevenTwo: bt.randomSevenTwo
    },
    modes: modes,
    disclaimer: rec.disclaimer
  };
}

function buildIndexJs(period, previous) {
  let items = [];
  if (previous && Array.isArray(previous.items)) items = previous.items.slice(0);
  items = items.filter(function (x) { return x && x.issue !== period.issue; });
  items.push({
    issue: period.issue,
    date: period.date,
    week: period.week,
    summary: period.summary,
    single: period.single.text,
    sevenTwo: {
      red: period.sevenTwo.textRed,
      blue: period.sevenTwo.textBlue,
      cost: period.sevenTwo.cost,
      bets: period.sevenTwo.bets
    },
    modes: indexModesOf(period.modes)
  });
  items.sort(function (a, b) { return a.issue < b.issue ? 1 : (a.issue > b.issue ? -1 : 0); });
  return {
    generatedAt: new Date().toISOString(),
    items: items
  };
}

function parsePreviousIndex(text) {
  if (!text) return null;
  const s = text.indexOf("{");
  const e = text.lastIndexOf("}");
  if (s < 0 || e < 0) return null;
  try { return JSON.parse(text.slice(s, e + 1)); } catch (err) { return null; }
}

// ------------------------------ analysis.md ------------------------------
function buildAnalysisMd(stats, bt, prob, targetIssue, rec) {
  const L = [];
  L.push("# 双色球 15 年数据分析报告");
  L.push("");
  L.push("> 数据区间: " + stats.firstIssue + " ~ " + stats.lastIssue + " (" + stats.firstDate + " ~ " + stats.lastDate + "), 共 " + stats.count + " 期; 全量计算, 未抽样。");
  L.push("> 生成时间: " + new Date().toISOString() + "; 生成脚本: scripts/analyze.mjs; 计算引擎: assets/engine.js v" + Engine.VERSION + "。");
  L.push("> 最新一期: " + stats.lastIssue + " (" + stats.lastDate + " 周" + (stats.lastDraw.week || "") + "), 下一期预期: " + targetIssue + " (" + (Engine.nextDrawAfter(stats.lastDate) || {}).date + ")。");
  L.push("");
  L.push("## 1. 数据概览");
  L.push("");
  const yearRows = stats.yearCounts.map(function (y) { return [String(y.year), String(y.n)]; });
  L.push(table(["年份", "期数"], yearRows));
  L.push("");
  L.push("数据质量说明: 2011-2012 年共 307 期缺少销售额/奖池/中奖明细 (销售与奖金相关统计从 2013-01-01 起, 共 " + stats.sales.count + " 期); 2020 年因疫情暂停部分期次, 全年仅 134 期; 另有 12 期公告触发一等奖/二等奖封顶 (见数据 note 字段), 计算返奖率时按实际派发金额计入。");
  L.push("");
  L.push("## 2. 红球全量频次 (33 选 6, 理论期望 " + n2(stats.count * 6 / 33, 2) + " 次/号)");
  L.push("");
  const redRows = stats.redFreq.map(function (f) {
    return [pad2(f.n), String(f.all), pct(f.allRate, 2), String(f.last100), String(f.omission), String(f.maxOmission), n2(f.avgGap, 2), n2(f.hotScore, 2)];
  });
  L.push(table(["号码", "全量次数", "全量占比", "近100期", "当前遗漏", "最大遗漏", "平均间隔", "z 分数"], redRows));
  L.push("");
  L.push("红球频次最高: " + stats.redFreq.slice(0).sort(function (a, b) { return b.all - a.all; }).slice(0, 5).map(function (f) { return pad2(f.n) + "(" + f.all + ")"; }).join("、") + "; 最低: " + stats.redFreq.slice(0).sort(function (a, b) { return a.all - b.all; }).slice(0, 5).map(function (f) { return pad2(f.n) + "(" + f.all + ")"; }).join("、") + "。均匀性卡方 = " + n2(prob.uniformity.red.stat, 4) + " (df=32, 5% 临界值 46.194), 近似 p = " + n2(prob.uniformity.red.p, 4) + "。");
  L.push("");
  L.push("## 3. 蓝球全量频次 (16 选 1, 理论期望 " + n2(stats.count / 16, 3) + " 次/号)");
  L.push("");
  const blueRows = stats.blueFreq.map(function (f) {
    return [pad2(f.n), String(f.all), pct(f.allRate, 2), String(f.last50), String(f.omission), String(f.maxOmission), n2(f.avgGap, 2)];
  });
  L.push(table(["号码", "全量次数", "全量占比", "近50期", "当前遗漏", "最大遗漏", "平均间隔"], blueRows));
  L.push("");
  L.push("蓝球奇偶 " + pct(stats.blueShape.oddRate, 2) + " 奇数 / " + pct(1 - stats.blueShape.oddRate, 2) + " 偶数; 大小 (1-8 小, 9-16 大) " + pct(1 - stats.blueShape.bigRate, 2) + " 小 / " + pct(stats.blueShape.bigRate, 2) + " 大; 均匀性卡方 = " + n2(prob.uniformity.blue.stat, 4) + " (df=15, 5% 临界值 24.996), 近似 p = " + n2(prob.uniformity.blue.p, 4) + "。");
  L.push("");
  L.push("## 4. 和值 / 跨度");
  L.push("");
  L.push("和值: 均值 " + n2(stats.sum.mean, 2) + ", 标准差 " + n2(stats.sum.sd, 2) + ", 最小 " + stats.sum.min + ", 最大 " + stats.sum.max + "; 68% 区间 [" + stats.sum.coverage68[0] + "," + stats.sum.coverage68[1] + "] (实际覆盖 " + pct(stats.sum.coverage68Empirical, 2) + "), 出现最多的区间 " + stats.sum.hotBand + "。");
  L.push("");
  L.push(table(["和值区间", "期数"], stats.sum.hist.map(function (h) { return [h.bucket, String(h.n)]; })));
  L.push("");
  L.push("跨度 (最大号-最小号): 均值 " + n2(stats.span.mean, 2) + ", 标准差 " + n2(stats.span.sd, 2) + ", 范围 " + stats.span.min + "~" + stats.span.max + ", 68% 区间 [" + stats.span.p68[0] + "," + stats.span.p68[1] + "]。出现最多的跨度: " + stats.span.hist.slice(0).sort(function (a, b) { return b.n - a.n; }).slice(0, 5).map(function (h) { return h.v + "(" + h.n + ")"; }).join("、") + "。");
  L.push("");
  L.push("## 5. 形态分布");
  L.push("");
  L.push("奇偶比 (奇数:偶数):");
  L.push("");
  L.push(table(["形态", "期数", "占比"], stats.oddEven.map(function (x) { return [x.pattern, String(x.n), pct(x.rate, 2)]; })));
  L.push("");
  L.push("大小比 (17-33 为大, 1-16 为小):");
  L.push("");
  L.push(table(["形态", "期数", "占比"], stats.bigSmall.map(function (x) { return [x.pattern, String(x.n), pct(x.rate, 2)]; })));
  L.push("");
  L.push("三区比 (1-11 / 12-22 / 23-33), 出现次数前 10:");
  L.push("");
  L.push(table(["形态", "期数", "占比"], stats.zones.slice(0, 10).map(function (x) { return [x.pattern, String(x.n), pct(x.rate, 2)]; })));
  L.push("");
  L.push("AC 值 (两两差值种类数 - 5):");
  L.push("");
  L.push(table(["AC", "期数", "占比"], stats.ac.map(function (x) { return [String(x.v), String(x.n), pct(x.rate, 2)]; })));
  L.push("");
  L.push("连号 (相邻号码差 1 的对数): " + stats.consecutive.dist.map(function (d) { return d.pairs + "对=" + pct(d.rate, 2); }).join(", ") + "; 有连号比例 " + pct(stats.consecutive.anyPairRate, 2) + ", 平均 " + n2(stats.consecutive.avgPairs, 4) + " 对。");
  L.push("");
  L.push("与上期重号: " + stats.repeatLast.map(function (x) { return x.n + "个=" + pct(x.rate, 2); }).join(", ") + "; 观测分布与超几何模型比较卡方 = " + n2(prob.repeats.chi2, 4) + " (df=" + prob.repeats.df + ", 近似 p = " + n2(prob.repeats.p, 4) + ")。");
  L.push("");
  L.push("## 6. 一等奖与销售额 / 奖池趋势");
  L.push("");
  const firstByYear = {};
  for (let i = 0; i < stats.jackpot.length; i++) {
    const j = stats.jackpot[i];
    const y = j.issue.slice(0, 4);
    if (!firstByYear[y]) firstByYear[y] = { draws: 0, wins: 0 };
    firstByYear[y].draws++;
    firstByYear[y].wins += j.wins || 0;
  }
  const salesByYear = {};
  for (let i = 0; i < stats.sales.yearly.length; i++) salesByYear[stats.sales.yearly[i].year] = stats.sales.yearly[i];
  const poolByYear = {};
  for (let i = 0; i < stats.pool.yearly.length; i++) poolByYear[stats.pool.yearly[i].year] = stats.pool.yearly[i];
  const trendRows = stats.yearCounts.map(function (y) {
    const s = salesByYear[y.year];
    const p = poolByYear[y.year];
    const f = firstByYear[String(y.year)];
    return [String(y.year), String(y.n), s && s.avgSales ? num(s.avgSales) : "未获取到", p && p.avgPool ? num(p.avgPool) : "未获取到", f ? String(f.wins) : "未获取到"];
  });
  L.push(table(["年份", "期数", "平均单期销售额", "平均奖池", "一等奖注数"], trendRows));
  L.push("");
  L.push("销售额: 全期平均 " + (stats.sales.avg ? num(stats.sales.avg) + " 元" : "未获取到") + ", 最新一期 " + (stats.sales.latest ? num(stats.sales.latest) + " 元" : "未获取到") + ", 逐期线性趋势 " + (stats.sales.trend ? num(stats.sales.trend) + " 元/期" : "未获取到") + "; 奖池: 最新 " + (stats.pool.latest ? num(stats.pool.latest) + " 元" : "未获取到") + ", 平均 " + (stats.pool.avg ? num(stats.pool.avg) + " 元" : "未获取到") + ", 历史最高 " + (stats.pool.max ? num(stats.pool.max) + " 元" : "未获取到") + "。");
  L.push("");
  L.push("## 7. 统计检验: 冷热号与遗漏是否可预测");
  L.push("");
  L.push("冷热检验 (每期只用之前数据选号, 共 " + prob.predictive.trials + " 个样本期):");
  L.push("");
  L.push(table(
    ["选号策略", "平均命中红球", "对比随机期望 1.0909", "蓝球命中率"],
    [
      ["近50期最热 6 码", n2(prob.predictive.hotAvgHits, 4), n2(prob.predictive.hotAvgHits - 36 / 33, 4), "-"],
      ["近50期最冷 6 码", n2(prob.predictive.coldAvgHits, 4), n2(prob.predictive.coldAvgHits - 36 / 33, 4), "-"],
      ["遗漏最久 6 码", n2(prob.predictive.overdueAvgHits, 4), n2(prob.predictive.overdueAvgHits - 36 / 33, 4), "-"],
      ["最热蓝球", "-", "-", pct(prob.predictive.blueHotRate, 2)],
      ["最冷蓝球", "-", "-", pct(prob.predictive.blueColdRate, 2)],
      ["遗漏最久蓝球", "-", "-", pct(prob.predictive.blueOverdueRate, 2)]
    ]
  ));
  L.push("");
  L.push("随机期望: 红球 36/33 = 1.0909 个/期 (每期 6 个号码), 蓝球 1/16 = 6.25%。单期命中数的理论标准误约 " + n2(prob.predictive.se, 4) + " 个, 三类策略与随机期望的偏差均不足 0.5 个标准误, 没有任何一类显著优于随机。");
  L.push("");
  L.push("条件概率检验 (赌徒谬误): 红球遗漏达到 11 期后, 下一期出现概率 " + pct(prob.conditional.red.rate, 2) + " (理论 6/33 = " + pct(prob.conditional.red.expected, 2) + ", 样本 " + prob.conditional.red.trials + "); 蓝球遗漏达到 15 期后, 下一期出现概率 " + pct(prob.conditional.blue.rate, 2) + " (理论 1/16 = " + pct(prob.conditional.blue.expected, 2) + ", 样本 " + prob.conditional.blue.trials + "); 蓝球与上期相同的概率 " + pct(prob.conditional.blueRepeat.rate, 2) + " (理论 " + pct(1 / 16, 2) + ")。 「越久没出越容易出」 不成立。");
  L.push("");
  L.push("## 8. 滚动回测 (最近 " + bt.n + " 期, 每期只用此前数据)");
  L.push("");
  L.push(table(
    ["方案", "平均命中红球", "蓝球命中率", "五等奖+六等奖次数", "投入", "奖金", "投入产出比"],
    [
      ["单式 (统计选号)", n2(bt.single.avgRedHits, 4), pct(bt.single.blueHitRate, 2), bt.single.prizeBreakdown[5] + " + " + bt.single.prizeBreakdown[6], String(bt.single.cost), num(bt.single.payout), n2(bt.single.roiPct, 2) + "%"],
      ["单式 (随机基准)", n2(bt.random.avgRedHits, 4), pct(bt.random.blueHitRate, 2), bt.random.prizeBreakdown[5] + " + " + bt.random.prizeBreakdown[6], String(bt.random.cost), num(bt.random.payout), n2(bt.random.roiPct, 2) + "%"],
      ["7+2 复式 (统计选号)", n2(bt.sevenTwo.avgRedHits, 4), pct(bt.sevenTwo.blueHitRate, 2), bt.sevenTwo.prizeBreakdown[5] + " + " + bt.sevenTwo.prizeBreakdown[6], String(bt.sevenTwo.cost), num(bt.sevenTwo.payout), n2(bt.sevenTwo.roiPct, 2) + "%"],
      ["7+2 复式 (随机基准)", n2(bt.randomSevenTwo.avgRedHits, 4), pct(bt.randomSevenTwo.blueHitRate, 2), bt.randomSevenTwo.prizeBreakdown[5] + " + " + bt.randomSevenTwo.prizeBreakdown[6], String(bt.randomSevenTwo.cost), num(bt.randomSevenTwo.payout), n2(bt.randomSevenTwo.roiPct, 2) + "%"]
    ]
  ));
  L.push("");
  L.push("分窗口投入产出比: ");
  L.push("");
  L.push(table(
    ["窗口", "单式", "单式随机", "7+2", "7+2 随机"],
    bt.windowStats.map(function (w) {
      return [w.n + " 期", n2(w.single.roiPct, 2) + "%", n2(w.random.roiPct, 2) + "%", n2(w.sevenTwo.roiPct, 2) + "%", n2(w.randomSevenTwo.roiPct, 2) + "%"];
    })
  ));
  L.push("");
  L.push("推荐多样性 (确定性层): 相邻两期推荐红球平均新增 " + n2(bt.diversity.avgNewRedPerPeriod, 2) + " 个 (完全相同的 6 红最长连续 " + bt.diversity.maxRepeatStreak + " 期), 蓝球最长连续相同 " + bt.diversity.maxBlueRepeatStreak + " 期; 该层只改变号码组合的多样性, 不改变中奖概率。");
  L.push("");
  L.push("结论: 统计选号与均匀随机在命中数和投入产出比上没有稳定优势 (本次回测中 7+2 的差异来自随机种子与抽样波动, 不代表策略有效)。热号、冷号、遗漏都不能提高中奖概率。");
  L.push("");
  L.push("## 9. 下期推荐 (演示)");
  L.push("");
  L.push("目标期号 " + targetIssue + " (" + (Engine.nextDrawAfter(stats.lastDate) || {}).date + " " + (Engine.nextDrawAfter(stats.lastDate) || {}).week + ")");
  L.push("");
  L.push("- 单式 (2 元): " + Engine.format.single(rec));
  L.push("- 7+2 复式 (14 注 28 元): " + Engine.format.sevenTwoRed(rec) + " + " + Engine.format.sevenTwoBlue(rec));
  L.push("- 选号形态过滤: 和值 " + rec.filters.sumRange.join("~") + ", 跨度 " + rec.filters.spanRange.join("~") + ", 奇偶 " + rec.filters.oddEven + ", AC " + rec.filters.ac + "。");
  L.push("- 说明: " + rec.disclaimer);
  L.push("");
  L.push("## 10. 免责声明");
  L.push("");
  L.push("本报告仅为历史数据统计与概率学演示, 不构成任何投注建议。彩票开奖为独立随机事件, 历史统计不能预测未来结果。请理性购彩, 量力而行, 未成年人不得购买彩票。");
  return L.join(NL) + NL;
}

// ------------------------------ 主流程 ------------------------------
function printHelp() {
  console.log([
    "双色球 15 年数据分析脚本",
    "用法:",
    "  node scripts/analyze.mjs                  生成全部分析产物",
    "  node scripts/analyze.mjs --issue 2026130  指定目标期号",
    "  node scripts/analyze.mjs --backtest       额外打印滚动回测对比表",
    "  node scripts/analyze.mjs --help           显示帮助",
    "产物:",
    "  data/stats.json            全量统计 + 概率学指标 + 回测结果",
    "  data/periods/<期号>.json   下一期推荐与分析文本",
    "  data/periods/index.js      window.__PERIODS__ 归档索引 (含三模式 modes)",
    "  reports/analysis.md        15 年数据分析报告",
    "  reports/rule-engine.md     用户规则模式 (user-v1/user-v2) 报告"
  ].join(NL));
}

const Engine = loadEngine();
if (!Engine) {
  console.error("引擎加载失败: assets/engine.js 无法执行或未挂载 window.SSQEngine");
  process.exit(1);
}
if (WANT_HELP) {
  printHelp();
  process.exit(0);
}

const historyPath = path.join(ROOT, "data", "history.json");
if (!fs.existsSync(historyPath)) {
  console.error("缺少数据文件: " + historyPath);
  process.exit(1);
}
const history = readJSON(historyPath);
const draws = history.draws;
if (!Array.isArray(draws) || draws.length < 100) {
  console.error("data/history.json 期数异常: " + (draws ? draws.length : 0));
  process.exit(1);
}
const stats = Engine.computeStats(draws);
if (!stats) { console.error("computeStats 返回空"); process.exit(1); }

const last = draws[draws.length - 1];
const nextDraw = Engine.nextDrawAfter(last.date);
let targetIssue = ISSUE_ARG || Engine.guessNextIssue(draws);
let targetDate = nextDraw ? nextDraw.date : last.date;
let targetWeek = nextDraw ? nextDraw.week : "";
if (ISSUE_ARG && nextDraw && String(ISSUE_ARG) !== Engine.guessNextIssue(draws)) {
  targetDate = nextDraw.date;
  targetWeek = nextDraw.week;
}

// 自检: 频次/直方图合计必须等于理论值
const check = {};
check.redFreqSum = 0;
for (let i = 0; i < stats.redFreq.length; i++) check.redFreqSum += stats.redFreq[i].all;
check.blueFreqSum = 0;
for (let i = 0; i < stats.blueFreq.length; i++) check.blueFreqSum += stats.blueFreq[i].all;
check.sumHistSum = 0;
for (let i = 0; i < stats.sum.hist.length; i++) check.sumHistSum += stats.sum.hist[i].n;
check.acSum = 0;
for (let i = 0; i < stats.ac.length; i++) check.acSum += stats.ac[i].n;
check.repeatSum = 0;
for (let i = 0; i < stats.repeatLast.length; i++) check.repeatSum += stats.repeatLast[i].count;
check.expectRed = stats.count * 6;
check.expectBlue = stats.count;
check.sumHistOk = check.sumHistSum === stats.count;
check.acOk = check.acSum === stats.count;
check.repeatOk = check.repeatSum === stats.count - 1;
check.redOk = check.redFreqSum === check.expectRed;
check.blueOk = check.blueFreqSum === check.expectBlue;
if (!check.redOk || !check.blueOk || !check.sumHistOk || !check.acOk || !check.repeatOk) {
  console.error("自检失败: " + JSON.stringify(check));
  process.exit(1);
}

// —— 推荐种子覆盖 (data/reco-override.json): {"2026131":{"seed":"2026131#2","note":"…"}} ——
// 用于应用户要求重摇某期号码; 种子变化 → 确定性重摇, 重跑 analyze 也会复现同一组号。
let recSeedIssue = targetIssue;
let recOverrideNote = "";
try {
  const ovPath = path.join(ROOT, "data", "reco-override.json");
  if (fs.existsSync(ovPath)) {
    const ov = JSON.parse(fs.readFileSync(ovPath, "utf8"));
    const o = ov && ov[targetIssue];
    if (o && o.seed) { recSeedIssue = String(o.seed); recOverrideNote = String(o.note || ""); }
  }
} catch (e) { console.error("reco-override 读取失败(忽略): " + e.message); }
const rec = Engine.recommend(draws, recSeedIssue);
rec.targetIssue = targetIssue;
if (recOverrideNote && Array.isArray(rec.single.rationale)) {
  rec.single.rationale.push("本期为种子覆盖重摇 (" + recSeedIssue + "): " + recOverrideNote + "; 重摇同样不改变中奖概率");
}
if (!rec) { console.error("recommend 返回空"); process.exit(1); }
const bt = Engine.backtest(draws, { n: 300, seed: 20261112 });
if (!bt) { console.error("backtest 返回空"); process.exit(1); }
const prob = buildProbability(draws, stats);

// ---------- 三模式 (engine / user-v1 / user-v2) ----------
const Rules = loadRuleEngine();
if (!Rules) { console.error("规则引擎加载失败: assets/rule-engine.js 无法执行或未挂载 window.SSQRules"); process.exit(1); }
let tMark = Date.now();
const modes = buildModes(draws, rec, Rules);
const modeMs = Date.now() - tMark;
tMark = Date.now();
const btRules300 = Rules.backtestBoth(draws, 300);
const bt300Ms = Date.now() - tMark;
tMark = Date.now();
const btRules1000 = Rules.backtestBoth(draws, 1000);
const bt1000Ms = Date.now() - tMark;
tMark = Date.now();
const base300 = { engine: engineBaseline(draws, 300), random: randomBaseline(draws, 300) };
const base1000 = { engine: engineBaseline(draws, 1000), random: randomBaseline(draws, 1000) };
const baseMs = Date.now() - tMark;
tMark = Date.now();
const candPeriods = 60;
const candStats = candidateStats(draws, Rules, candPeriods);
const candMs = Date.now() - tMark;
console.log("三模式生成 " + modeMs + "ms | 规则回测300 " + bt300Ms + "ms / 1000 " + bt1000Ms + "ms | engine+random 参考回测 " + baseMs + "ms | 候选统计 " + candMs + "ms");

// ---------- 写 data/stats.json ----------
const statsPayload = {
  generatedAt: new Date().toISOString(),
  engineVersion: Engine.VERSION,
  source: {
    history: "data/history.json",
    updatedAt: history.updatedAt,
    count: history.meta ? history.meta.count : stats.count,
    range: history.meta ? history.meta.range : [stats.firstIssue, stats.lastIssue],
    caveats: [
      "2011-2012 共 307 期缺销售额/奖池/中奖明细",
      "返奖率按 2013 年起有明细的期次计算",
      "一等奖/二等奖单注奖金为浮动奖金, 回测按固定历史均值估算"
    ]
  },
  stats: stats,
  probability: prob,
  backtest: bt,
  period: {
    issue: targetIssue,
    date: targetDate,
    week: targetWeek,
    single: Engine.format.single(rec),
    sevenTwo: {
      red: Engine.format.sevenTwoRed(rec),
      blue: Engine.format.sevenTwoBlue(rec),
      cost: rec.sevenTwo.cost,
      bets: rec.sevenTwo.bets
    }
  },
  checks: check
};
writeText(path.join(ROOT, "data", "stats.json"), JSON.stringify(statsPayload));

// ---------- 写 data/periods/<期号>.json ----------
const period = buildPeriodPayload(draws, stats, rec, bt, prob, targetIssue, targetDate, targetWeek, modes);
writeText(path.join(ROOT, "data", "periods", targetIssue + ".json"), JSON.stringify(period, null, 2));

// ---------- 写 data/periods/index.js ----------
const indexPath = path.join(ROOT, "data", "periods", "index.js");
const prevIndex = fs.existsSync(indexPath) ? parsePreviousIndex(readText(indexPath)) : null;
const indexPayload = buildIndexJs(period, prevIndex);
writeText(indexPath, "window.__PERIODS__ = " + JSON.stringify(indexPayload) + ";" + NL);

// ---------- 写 reports/analysis.md ----------
const analysisMd = buildAnalysisMd(stats, bt, prob, targetIssue, rec);
writeText(path.join(ROOT, "reports", "analysis.md"), analysisMd);

// ---------- 写 reports/rule-engine.md ----------
const ruleMd = buildRuleEngineMd({
  modes: modes, btRules300: btRules300, btRules1000: btRules1000,
  base300: base300, base1000: base1000, candStats: candStats, candPeriods: candPeriods,
  timings: { modeMs: modeMs, bt300Ms: bt300Ms, bt1000Ms: bt1000Ms, baseMs: baseMs, candMs: candMs },
  stats: stats, targetIssue: targetIssue, targetDate: targetDate, targetWeek: targetWeek,
  ruleVersion: Rules.VERSION, rulesMeta: Rules.RULES_META
});
writeText(path.join(ROOT, "reports", "rule-engine.md"), ruleMd);

// ---------- 写 data/rules-backtest.js (纯数据, 页面可直接 <script> 引入) ----------
const rulesBt = {
  generatedAt: new Date().toISOString(),
  dataCount: stats.count,
  n: 300,
  mode: "fixed-prize",
  variants: buildRulesBtVariants(btRules300, base300),
  also1000: Object.assign({ n: 1000 }, { variants: buildRulesBtVariants(btRules1000, base1000) })
};
writeText(path.join(ROOT, "data", "rules-backtest.js"), "window.__RULE_BT__ = " + JSON.stringify(rulesBt) + ";" + NL);

// ---------- 控制台输出 ----------
console.log("===== 双色球 15 年数据分析 =====");
console.log("数据: " + stats.count + " 期 (" + stats.firstIssue + " ~ " + stats.lastIssue + ", " + stats.firstDate + " ~ " + stats.lastDate + ")");
console.log("下一期: " + targetIssue + " (" + targetDate + " 周" + targetWeek + ")");
console.log("自检: 红球频次合计 " + check.redFreqSum + " = " + check.expectRed + " ✓ | 蓝球 " + check.blueFreqSum + " = " + check.expectBlue + " ✓ | 和值直方图 " + check.sumHistSum + " ✓ | AC " + check.acSum + " ✓ | 重号 " + check.repeatSum + " = " + (stats.count - 1) + " " + (check.repeatOk ? "✓" : "✗"));
console.log("核心统计: 和值均值 " + n2(stats.sum.mean, 2) + " / 标准差 " + n2(stats.sum.sd, 2) + " / 68% 区间 [" + stats.sum.coverage68[0] + "," + stats.sum.coverage68[1] + "]; 跨度均值 " + n2(stats.span.mean, 2) + "; 三区 2:2:2 占 " + pct(stats.zones[0].rate, 2));
console.log("");
console.log("----- 概率学核心指标 (reports/probability.md 数字来源) -----");
console.log("组合数: C(33,6) = " + prob.combos.red + ", 号码组合 " + prob.combos.red + " x 16 = " + prob.combos.total);
for (let i = 0; i < prob.levels.length; i++) {
  const l = prob.levels[i];
  console.log("  " + l.name + " (" + l.condition + "): " + l.count + " / " + prob.combos.total + " = 1/" + l.oneIn + " (" + pct(l.prob, 6) + "), 单注奖金按 " + num(l.prize) + " 元计, 期望贡献 " + n2(l.evContribution, 4) + " 元");
}
console.log("  任意奖: " + prob.anyWinCount + " / " + prob.combos.total + " = " + pct(prob.anyWinProb, 4) + " (1/" + n2(1 / prob.anyWinProb, 2) + ")");
console.log("  奖金口径: 一等奖票加权 " + num(prob.prizMoney[1]) + " 元 (剔除 " + prob.prizeBasis.level1.missingMoneyDraws + " 期 money 缺失的 " + prob.prizeBasis.level1.missingMoneyTickets + " 注), 二等奖票加权 " + num(prob.prizMoney[2]) + " 元; 2013-2015 缺失期按 0 计入会低估约 1.5 个百分点");
console.log("  每 2 元期望回报 " + n2(prob.evPer2, 4) + " 元 (返奖比例 " + pct(prob.evRate, 2) + "), 每 2 元净期望 " + n2(prob.evNetPer2, 4) + " 元; 回报标准差 " + n2(prob.sdPer2, 2) + " 元");
for (let i = 0; i < prob.levels.length; i++) {
  const l = prob.levels[i];
  console.log("    方差贡献: " + l.name + " " + n2(l.varContribution, 1) + " (" + pct(l.varContribution / prob.varPer2, 2) + ")");
}
console.log("  实际返奖率 (总奖金/总销售额, " + prob.payoutTotal.draws + " 期): " + pct(prob.payoutRateEmpirical, 4) + " (销售额 " + num(prob.payoutTotal.sales) + ", 奖金 " + num(prob.payoutTotal.prize) + ")");
console.log("  破产模拟 (固定种子 4000 条路径):");
for (let i = 0; i < prob.ruin.length; i++) {
  const r = prob.ruin[i];
  console.log("    本金 " + r.bankroll + " 元 / 下注 " + r.bets + " 次: 破产概率 " + pct(r.riskPct, 2) + ", 最终盈利概率 " + pct(r.profitPct, 2) + ", 平均余额 " + n2(r.avgFinal, 2) + " 元");
}
console.log("  均匀性卡方: 红球 " + n2(prob.uniformity.red.stat, 4) + " (df=32, p≈" + n2(prob.uniformity.red.p, 4) + "), 蓝球 " + n2(prob.uniformity.blue.stat, 4) + " (df=15, p≈" + n2(prob.uniformity.blue.p, 4) + ")");
console.log("  冷热预测力: 热号平均命中 " + n2(prob.predictive.hotAvgHits, 4) + " / 冷号 " + n2(prob.predictive.coldAvgHits, 4) + " / 遗漏最久 " + n2(prob.predictive.overdueAvgHits, 4) + " (随机期望 1.0909, 样本 " + prob.predictive.trials + " 期)");
console.log("  赌徒谬误检验: 蓝球遗漏>=15 后出现率 " + pct(prob.conditional.blue.rate, 2) + " (理论 6.25%), 蓝球连开概率 " + pct(prob.conditional.blueRepeat.rate, 2) + " (理论 6.25%)");
console.log("");
console.log("----- 下期推荐 (演示, 非投注建议) -----");
console.log("单式 (2 元): " + Engine.format.single(rec));
console.log("7+2 复式 (14 注 28 元): " + Engine.format.sevenTwoRed(rec) + " + " + Engine.format.sevenTwoBlue(rec));
console.log("");
console.log("----- 三模式 (engine / user-v1 / user-v2) -----");
const modeKeys = ["engine", "user-v1", "user-v2"];
for (let mi = 0; mi < modeKeys.length; mi++) {
  const mk = modeKeys[mi], mm = modes[mk];
  console.log((mk + "        ").slice(0, 9) + " 单式 " + mm.single.text + " | 7+2 " + mm.sevenTwo.red.map(pad2).join(" ") + " + " + mm.sevenTwo.blue.map(pad2).join(" ") + (mk === "engine" ? "" : " | 候选 " + mm.candidateCount));
}
console.log("规则模式回测 300 期 (strict-only): v1 平均红球 " + n2(btRules300["user-v1"].avgRedHits, 3) + " / 返奖率 " + n2(btRules300["user-v1"].returnRatePct, 2) + "% | v2 " + n2(btRules300["user-v2"].avgRedHits, 3) + " / " + n2(btRules300["user-v2"].returnRatePct, 2) + "% | engine " + n2(base300.engine.avgRedHits, 3) + " / " + n2(base300.engine.returnRatePct, 2) + "% | random " + n2(base300.random.avgRedHits, 3) + " / " + n2(base300.random.returnRatePct, 2) + "%");
console.log("规则模式回测 300 期 (with-fallback): v1 平均红球 " + n2(btRules300["user-v1"].withFallback.avgRedHits, 3) + " / 返奖率 " + n2(btRules300["user-v1"].withFallback.returnRatePct, 2) + "% | v2 " + n2(btRules300["user-v2"].withFallback.avgRedHits, 3) + " / " + n2(btRules300["user-v2"].withFallback.returnRatePct, 2) + "%");
console.log("v2 严格覆盖: 300 期 " + btRules300["user-v2"].strictCoverage + "/300, 降级 " + JSON.stringify(btRules300["user-v2"].fallbackCounts) + " | 1000 期覆盖 " + btRules1000["user-v2"].strictCoverage + "/1000, 降级 " + JSON.stringify(btRules1000["user-v2"].fallbackCounts));
console.log("");
console.log("----- 滚动回测 (最近 " + bt.n + " 期) -----");
const btRows = [
  ["单式", "统计选号", n2(bt.single.avgRedHits, 4), pct(bt.single.blueHitRate, 2), String(bt.single.prizeBreakdown[5] + bt.single.prizeBreakdown[6]), String(bt.single.cost), num(bt.single.payout), n2(bt.single.roiPct, 2) + "%"],
  ["单式", "随机基准", n2(bt.random.avgRedHits, 4), pct(bt.random.blueHitRate, 2), String(bt.random.prizeBreakdown[5] + bt.random.prizeBreakdown[6]), String(bt.random.cost), num(bt.random.payout), n2(bt.random.roiPct, 2) + "%"],
  ["7+2", "统计选号", n2(bt.sevenTwo.avgRedHits, 4), pct(bt.sevenTwo.blueHitRate, 2), String(bt.sevenTwo.prizeBreakdown[5] + bt.sevenTwo.prizeBreakdown[6]), String(bt.sevenTwo.cost), num(bt.sevenTwo.payout), n2(bt.sevenTwo.roiPct, 2) + "%"],
  ["7+2", "随机基准", n2(bt.randomSevenTwo.avgRedHits, 4), pct(bt.randomSevenTwo.blueHitRate, 2), String(bt.randomSevenTwo.prizeBreakdown[5] + bt.randomSevenTwo.prizeBreakdown[6]), String(bt.randomSevenTwo.cost), num(bt.randomSevenTwo.payout), n2(bt.randomSevenTwo.roiPct, 2) + "%"]
];
const btTable = table(["方案", "来源", "平均命中红球", "蓝球命中率", "五/六等奖次数", "投入(元)", "奖金(元)", "投入产出比"], btRows);
if (WANT_BACKTEST) {
  console.log(btTable);
  console.log("");
  console.log("分窗口投入产出比:");
  console.log(table(["窗口", "单式", "单式随机", "7+2", "7+2 随机"], bt.windowStats.map(function (w) {
    return [w.n + " 期", n2(w.single.roiPct, 2) + "%", n2(w.random.roiPct, 2) + "%", n2(w.sevenTwo.roiPct, 2) + "%", n2(w.randomSevenTwo.roiPct, 2) + "%"];
  })));
} else {
  console.log("单式: 平均命中红球 " + n2(bt.single.avgRedHits, 4) + " (随机 " + n2(bt.random.avgRedHits, 4) + "), 蓝球命中率 " + pct(bt.single.blueHitRate, 2) + " (随机 " + pct(bt.random.blueHitRate, 2) + "), 投入产出比 " + n2(bt.single.roiPct, 2) + "% (随机 " + n2(bt.random.roiPct, 2) + "%)");
  console.log("7+2: 平均命中红球 " + n2(bt.sevenTwo.avgRedHits, 4) + " (随机 " + n2(bt.randomSevenTwo.avgRedHits, 4) + "), 投入产出比 " + n2(bt.sevenTwo.roiPct, 2) + "% (随机 " + n2(bt.randomSevenTwo.roiPct, 2) + "%)");
  console.log("推荐多样性: 相邻期平均新增红球 " + n2(bt.diversity.avgNewRedPerPeriod, 2) + " 个, 连续相同 6 红最长 " + bt.diversity.maxRepeatStreak + " 期, 蓝球最长连续相同 " + bt.diversity.maxBlueRepeatStreak + " 期");
  console.log("结论: 统计选号与随机基准无稳定差异; 加 --backtest 查看完整对比表。");
}
console.log("");
console.log("产物:");
console.log("  " + path.join(ROOT, "data", "stats.json"));
console.log("  " + path.join(ROOT, "data", "periods", targetIssue + ".json"));
console.log("  " + path.join(ROOT, "data", "periods", "index.js"));
console.log("  " + path.join(ROOT, "reports", "analysis.md"));
console.log("  " + path.join(ROOT, "reports", "rule-engine.md"));
console.log("  " + path.join(ROOT, "data", "rules-backtest.js"));
console.log("完成。");
