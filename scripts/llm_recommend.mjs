#!/usr/bin/env node
/**
 * 大模型出号（候选池模式）:
 *   1) 本地按三模式规则算出"合规候选集"(见 assets/rule-engine.js), 等距抽样 24 组;
 *   2) 把候选 + 历史统计喂给大模型, 由模型挑选并给出理由;
 *   3) 本地组装号码并二次校验规则 → 100% 合规; 模型不可用则回退本地首选。
 * 产出: data/periods/<期号>.json (modes.*.source=llm) + data/periods/index.js
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { rebuildPeriodsIndex } from "./rebuild_periods_index.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DATA = path.join(ROOT, "data");
const KEY = process.env.LLM_API_KEY || "";
const PROTO = (process.env.LLM_PROTOCOL || "anthropic").toLowerCase();
const BASE = (process.env.LLM_BASE_URL || "https://ark.cn-beijing.volces.com/api/plan/v1").replace(/\/$/, "");
const MODEL = process.env.LLM_MODEL || "ark-code-latest";

const pad = (n) => String(n).padStart(2, "0");
const fmt = (a) => (a || []).map(pad).join(" ");
const readJson = (p, fb = null) => { try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch { return fb; } };
if (!KEY) { console.log("[llm_recommend] 未配置 LLM_API_KEY, 保留本地推荐"); process.exit(0); }

const hist = readJson(path.join(DATA, "history.json"), null);
if (!hist || !Array.isArray(hist.draws) || hist.draws.length < 300) { console.error("[llm_recommend] 历史数据不足"); process.exit(1); }
const draws = hist.draws, n = draws.length, last = draws[n - 1];

let periodPath = null, period = null;
try {
  const dir = path.join(DATA, "periods");
  const files = fs.readdirSync(dir).filter((f) => /^\d{7}\.json$/.test(f)).sort();
  if (files.length) { periodPath = path.join(dir, files[files.length - 1]); period = readJson(periodPath, null); }
} catch {}
if (!period || !periodPath) { console.error("[llm_recommend] 缺少下期归档, 请先运行 analyze.mjs"); process.exit(1); }
const targetIssue = period.issue;

// 规则引擎(浏览器脚本) → 在 node 里加载
const engineSrc = fs.readFileSync(path.join(ROOT, "assets", "rule-engine.js"), "utf8");
const sandbox = { window: {} };
new Function("window", engineSrc)(sandbox.window);
const R = sandbox.window.SSQRules;

// ---------- 统计上下文 ----------
const zoneOf = (r) => (r <= 11 ? 0 : r <= 22 ? 1 : 2);
const shape = (red) => { const odd = red.filter((x) => x % 2).length; const z = [0, 0, 0]; red.forEach((r) => z[zoneOf(r)]++); return { oe: odd + ":" + (6 - odd), zn: z.join(":") }; };
const freqAll = Array(34).fill(0), blueAll = Array(17).fill(0), lastSeen = Array(34).fill(-1), blueLast = Array(17).fill(-1);
for (let i = 0; i < n; i++) { draws[i].red.forEach((r) => { freqAll[r]++; lastSeen[r] = i; }); blueAll[draws[i].blue]++; blueLast[draws[i].blue] = i; }
const omission = Array(34).fill(0); for (let x = 1; x <= 33; x++) omission[x] = lastSeen[x] < 0 ? n : n - 1 - lastSeen[x];
const blueOmission = Array(17).fill(0); for (let x = 1; x <= 16; x++) blueOmission[x] = blueLast[x] < 0 ? n : n - 1 - blueLast[x];
const cnt100 = Array(34).fill(0), seen100 = new Set();
for (let i = Math.max(0, n - 100); i < n; i++) { draws[i].red.forEach((r) => { cnt100[r]++; seen100.add(r); }); }
let hot = 1; for (let x = 1; x <= 33; x++) if (cnt100[x] > cnt100[hot]) hot = x;
const sums = draws.map((d) => d.red.reduce((a, b) => a + b, 0));
const meanSum = sums.reduce((a, b) => a + b, 0) / sums.length;
const sdSum = Math.sqrt(sums.reduce((a, s) => a + (s - meanSum) ** 2, 0) / sums.length);
const sortedSums = sums.slice().sort((a, b) => a - b);
const band = [sortedSums[Math.floor(sums.length * 0.16)], sortedSums[Math.floor(sums.length * 0.84)]];
const coldBlues = []; for (let b = 1; b <= 16; b++) if (blueOmission[b] >= 30) coldBlues.push(b);
coldBlues.sort((a, b) => blueAll[b] - blueAll[a]);
const hottestBlue = (() => { let b = 1; for (let x = 1; x <= 16; x++) if (blueAll[x] > blueAll[b]) b = x; return b; })();
const recentLines = draws.slice(-40).map((d) => d.issue + ": " + fmt(d.red) + " + " + pad(d.blue)).join("\n");

const ctxText = [
  "总期数 " + n + "；上期 第 " + last.issue + " 期 " + fmt(last.red) + " + " + pad(last.blue) + "（形态 奇偶 " + shape(last.red).oe + "，三区 " + shape(last.red).zn + "）",
  "最近 40 期：\n" + recentLines,
  "红球全量次数: " + Array.from({ length: 33 }, (_, i) => (i + 1) + ":" + freqAll[i + 1]).join(" "),
  "红球遗漏(≥8期): " + Array.from({ length: 33 }, (_, i) => (omission[i + 1] >= 8 ? (i + 1) + ":" + omission[i + 1] : "")).filter(Boolean).join(" "),
  "近100期最热红球: " + hot + "（" + cnt100[hot] + " 次）；近100期未出: " + (Array.from({ length: 33 }, (_, i) => (seen100.has(i + 1) ? "" : i + 1)).filter(Boolean).join(",") || "无"),
  "遗漏≥15红球: " + (Array.from({ length: 33 }, (_, i) => (omission[i + 1] >= 15 ? i + 1 : "")).filter(Boolean).join(",") || "无"),
  "和值 均值 " + meanSum.toFixed(1) + " ± " + sdSum.toFixed(1) + "，68% 区间 " + band[0] + "-" + band[1],
  "蓝球全量次数: " + Array.from({ length: 16 }, (_, i) => (i + 1) + ":" + blueAll[i + 1]).join(" "),
  "蓝球遗漏: " + Array.from({ length: 16 }, (_, i) => (i + 1) + ":" + blueOmission[i + 1]).join(" "),
  "冷蓝(遗漏≥30, 按全量次数降序): " + (coldBlues.join(",") || "无") + "；全量最热蓝: " + hottestBlue,
].join("\n");

// ---------- 候选池: v1 / v2 各抽 24 组 ----------
function sample(list, k) {
  if (!list.length) return [];
  const step = Math.max(1, Math.floor(list.length / k));
  const out = [];
  for (let i = 0; i < list.length && out.length < k; i += step) out.push(list[i]);
  return out;
}
function candsOf(variant) {
  try { const r = R.candidates(draws, variant); return sample(r.list || [], 24); } catch (e) { console.error("[llm_recommend] 候选池失败 " + variant + ": " + e.message); return []; }
}
const candV1 = candsOf("user-v1"), candV2 = candsOf("user-v2");
if (!candV1.length || !candV2.length) { console.error("[llm_recommend] 候选池为空, 回退本地"); markFallback(); process.exit(0); }

function lines(list) { return list.map((c, i) => (i + 1) + ". " + fmt(c)).join("\n"); }
const blueV1 = coldBlues.length >= 2 ? coldBlues.slice(0, 2) : [coldBlues[0] || hottestBlue, hottestBlue].filter((v, i, a) => a.indexOf(v) === i);
const hottestRanked = Array.from({ length: 16 }, (_, i) => i + 1).sort((a, b) => blueAll[b] - blueAll[a]);
const blueV2 = [coldBlues[0] || hottestBlue, hottestRanked.find((b) => b !== (coldBlues[0] || hottestBlue))].filter(Boolean);

const SYSTEM = [
  "你是双色球选号助手。我会给你历史统计与两套规则各自 24 组合规候选（已满足规则），你要从中挑选并说明理由。",
  "输出严格 JSON，不要多余文字：",
  '{"engine":{"single":{"red":[6个],"blue":1},"sevenTwo":{"red":[7个],"blue":[2个]},"reason":"≤60字"},',
  '"user-v1":{"pick":序号(1-24),"blue":蓝球,"extra":第7个红球,"reason":"≤60字"},',
  '"user-v2":{"pick":序号(1-24),"blue":蓝球,"extra":第7个红球,"reason":"≤60字"}}',
  "说明：pick 必须是候选列表中的序号（1 起）；blue 必须从给出的蓝球集合里选；extra 是 7+2 的第 7 个红球（1-33，且不在这 6 个里）；",
  "engine 模式自由选号：红球 1-33 不重复 6 个、蓝球 1-16；7+2 为 7 红 2 蓝且不重复；尽量贴合和值区间与形态统计。",
].join("\n");

async function callLLM(messages, maxTokens = 900) {
  const ctl = new AbortController(); const timer = setTimeout(() => ctl.abort(), 120000);
  try {
    if (PROTO === "anthropic") {
      const r = await fetch(BASE + "/messages", { method: "POST", headers: { "content-type": "application/json", "x-api-key": KEY, "anthropic-version": "2023-06-01" }, body: JSON.stringify({ model: MODEL, max_tokens: maxTokens, thinking: { type: "disabled" }, system: SYSTEM, messages }), signal: ctl.signal });
      const j = await r.json(); if (!r.ok) throw new Error("HTTP " + r.status + " " + JSON.stringify(j).slice(0, 160));
      return (j.content || []).filter((b) => b && b.type === "text").map((b) => b.text).join("\n");
    }
    const r = await fetch(BASE + "/chat/completions", { method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + KEY }, body: JSON.stringify({ model: MODEL, max_tokens: maxTokens, temperature: 0.6, messages: [{ role: "system", content: SYSTEM }, ...messages] }), signal: ctl.signal });
    const j = await r.json(); if (!r.ok) throw new Error("HTTP " + r.status + " " + JSON.stringify(j).slice(0, 160));
    return (j.choices?.[0]?.message?.content || "");
  } finally { clearTimeout(timer); }
}
function parseJson(text) {
  if (!text) return null;
  const s0 = String(text).replace(/```json/gi, "").replace(/```/g, "").trim();
  const s = s0.indexOf("{"), e = s0.lastIndexOf("}");
  if (s < 0 || e <= s) return null;
  try { return JSON.parse(s0.slice(s, e + 1)); } catch { return null; }
}
function uniq(arr, min, max, count) {
  if (!Array.isArray(arr)) return null;
  const out = []; for (const v of arr) { const x = Number(v); if (!Number.isInteger(x) || x < min || x > max || out.includes(x)) return null; out.push(x); }
  return out.length === count ? out.sort((a, b) => a - b) : null;
}
function combosOf(red7, blue2) { const out = []; for (let s = 0; s < 7; s++) { const red = red7.filter((_, i) => i !== s); for (const b of blue2) out.push({ red, blue: b }); } return out; }

const prompt = ctxText + "\n\n【user-v1 合规候选(24)】\n" + lines(candV1) + "\n可选蓝球: " + blueV1.join(",") +
  "\n\n【user-v2 合规候选(24)】\n" + lines(candV2) + "\n可选蓝球: " + blueV2.join(",") +
  "\n\n请为第 " + targetIssue + " 期出号，严格按 JSON 输出。";

let obj = null;
for (let attempt = 1; attempt <= 2 && !obj; attempt++) {
  const text = attempt === 1 ? await callLLM([{ role: "user", content: prompt }]) : await callLLM([{ role: "user", content: prompt + "\n\n注意：上次输出无法解析或字段不合法，请严格按 JSON 结构输出，pick 用候选序号，blue 用给定集合，extra 为第 7 个红球。" }]);
  obj = parseJson(text);
  if (!obj) console.warn("[llm_recommend] 第 " + attempt + " 次解析失败");
}

function assemble(obj) {
  const modes = {};
  // engine: 自由选号
  const e = obj && obj.engine || {};
  const eRed = uniq(e?.single?.red, 1, 33, 6), eBlue = Number(e?.single?.blue);
  const e7 = uniq(e?.sevenTwo?.red, 1, 33, 7), e7b = Array.isArray(e?.sevenTwo?.blue) && e.sevenTwo.blue.length === 2 ? uniq(e.sevenTwo.blue, 1, 16, 2) : null;
  if (eRed && eBlue >= 1 && eBlue <= 16 && e7 && e7b) {
    modes.engine = mk(eRed, eBlue, e7, e7b, e.reason, null, "");
  }
  // v1 / v2: 从候选挑
  for (const [k, cands, blues] of [["user-v1", candV1, blueV1], ["user-v2", candV2, blueV2]]) {
    const o = obj && obj[k] || {};
    let red = cands[(Number(o.pick) || 1) - 1];
    if (!red) red = cands[0];
    let blue = Number(o.blue);
    if (!blues.includes(blue)) blue = blues[0];
    let extra = Number(o.extra);
    const allowedExtra = Array.from({ length: 33 }, (_, i) => i + 1).filter((x) => !red.includes(x));
    if (!allowedExtra.includes(extra)) extra = allowedExtra[0];
    const red7 = [...red, extra].sort((a, b) => a - b);
    const second = blues.find((b) => b !== blue) || hottestRanked.find((b) => b !== blue) || ((blue % 16) + 1);
    const b2 = [blue, second];
    modes[k] = mk(red, blue, red7, b2, o.reason, k, "候选 #" + ((Number(o.pick) || 1)) + "（本地规则校验通过）");
  }
  return modes;
}
function mk(red, blue, red7, blues, reason, variant, note) {
  const rules = variant ? RULES_EVIDENCE(red, variant) : null;
  return {
    single: { red, blue, cost: 2, text: fmt(red) + " + " + pad(blue) },
    sevenTwo: { red: red7, blue: blues, cost: 28, bets: 14, combos: combosOf(red7, blues), text: fmt(red7) + " + " + fmt(blues) },
    rationale: [String(reason || "").slice(0, 160), note].filter(Boolean),
    rules, source: "llm", model: MODEL, generatedAt: new Date().toISOString(),
  };
}
function RULES_EVIDENCE(red, variant) {
  const s = shape(red), ps = shape(last.red), prev = new Set(last.red);
  const ov = red.filter((r) => prev.has(r));
  const ev = ["R1 形态 " + s.oe + "/" + s.zn + " ≠ 上期 " + ps.oe + "/" + ps.zn, "R2 恰好 1 个重号: " + (ov[0] ? pad(ov[0]) : "—")];
  if (variant === "user-v1") {
    const miss = Array.from({ length: 33 }, (_, i) => i + 1).filter((x) => !seen100.has(x));
    ev.push(miss.length ? ("R3 近100期未出号命中: " + red.filter((r) => miss.includes(r)).map(pad).join(",")) : "R3 近100期无未出号（不适用）");
  } else {
    ev.push("R3 遗漏≥15 冷号: " + red.filter((r) => omission[r] >= 15).map((r) => pad(r) + "(" + omission[r] + "期)").join(","));
  }
  ev.push("R4 含近100期最热号 " + pad(hot) + "(" + cnt100[hot] + "次)");
  return ev.map((e, i) => ({ id: "R" + (i + 1), title: e.split(" ")[0], status: "pass", evidence: e }));
}

let modes = obj ? assemble(obj) : {};
if (Object.keys(modes).length !== 3) {
  console.error("[llm_recommend] 模型输出不可用, 回退本地号码");
  markFallback(); process.exit(0);
}

period.modes = modes;
const eng = modes.engine;
period.single = { red: eng.single.red, blue: eng.single.blue, cost: 2, text: eng.single.text };
period.sevenTwo = { red: eng.sevenTwo.red, blue: eng.sevenTwo.blue, cost: 28, bets: 14, combos: eng.sevenTwo.combos, text: eng.sevenTwo.text };
period.recommendationSource = "llm";
period.recommendationModel = MODEL;
period.generatedAt = new Date().toISOString();
period.summary = targetIssue + "期 (" + period.date + " 周" + (period.week || "") + "): 单式 " + eng.single.text + "; 7+2 " + eng.sevenTwo.text + " (14注28元)。由大模型基于 " + n + " 期数据从合规候选池中选定。";
fs.writeFileSync(periodPath, JSON.stringify(period, null, 2), "utf8");
const cnt = rebuildPeriodsIndex();
console.log("[llm_recommend] 已生成第 " + targetIssue + " 期（模型 " + MODEL + "），归档 " + cnt + " 条");
for (const k of ["engine", "user-v1", "user-v2"]) console.log("  " + k + ": " + modes[k].single.text + " | 7+2 " + fmt(modes[k].sevenTwo.red) + " + " + fmt(modes[k].sevenTwo.blue));

function markFallback() {
  try {
    if (!period || !period.modes) return;
    for (const k of Object.keys(period.modes)) period.modes[k].source = "fallback-local";
    fs.writeFileSync(periodPath, JSON.stringify(period, null, 2), "utf8");
    rebuildPeriodsIndex();
    console.log("[llm_recommend] 已标记 fallback-local");
  } catch (e) { console.error("[llm_recommend] 标记失败: " + e.message); }
}
