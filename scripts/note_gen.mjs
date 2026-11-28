#!/usr/bin/env node
/**
 * 规则版自动分析 (零成本, 无需大模型)
 * 每期开奖后生成一段中文分析, 写入:
 *   - data/periods/<下期期号>.ai.md
 *   - reports/ai-notes.md (追加)
 *   - data/ai-notes.js   (window.__AI_NOTES__, 供网页展示)
 * 若配置 LLM_API_KEY, 随后由 scripts/llm_note.mjs 用大模型覆盖文字版(标记 source=llm)。
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildNotesIndex } from "./notes-index.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DATA = path.join(ROOT, "data");
const REPORTS = path.join(ROOT, "reports");

const readJson = (p, fb = null) => { try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch { return fb; } };
const pad = (n) => String(n).padStart(2, "0");
const fmt = (a) => (a || []).map(pad).join(" ");
const yi = (v) => (v ? (v / 1e8).toFixed(2) + " 亿" : "—");

const meta = readJson(path.join(DATA, "meta.json"), null);
if (!meta || !meta.latest) { console.error("[note_gen] 缺少 meta.json"); process.exit(0); }
const last = meta.latest;
const draws = readJson(path.join(DATA, "history.json"), null)?.draws || [];
const statsRoot = readJson(path.join(DATA, "stats.json"), null);
const stats = statsRoot?.stats || statsRoot || {}; // stats.json: {stats:{...}, probability:{...}}
const prob = statsRoot?.probability || {};

// 下期归档 (含三模式)
let period = null, periodPath = null;
try {
  const dir = path.join(DATA, "periods");
  const files = fs.readdirSync(dir).filter((f) => /^\d{7}\.json$/.test(f)).sort();
  if (files.length) { periodPath = path.join(dir, files[files.length - 1]); period = readJson(periodPath, null); }
} catch {}

// 规则回测 (vm 加载 __RULE_BT__)
let bt = null;
try {
  const src = fs.readFileSync(path.join(DATA, "rules-backtest.js"), "utf8");
  const sandbox = { window: {} };
  // eslint-disable-next-line no-new-func
  new Function("window", src)(sandbox.window);
  bt = sandbox.window.__RULE_BT__ || null;
} catch {}

// 上期形态
const red = (last.red || []).slice().sort((a, b) => a - b);
const sum = red.reduce((a, b) => a + b, 0);
const span = red.length ? red[red.length - 1] - red[0] : 0;
const odd = red.filter((x) => x % 2).length;
const zones = [0, 0, 0];
red.forEach((r) => zones[r <= 11 ? 0 : r <= 22 ? 1 : 2]++);
const j1 = (last.prizes || []).find((p) => p.lvl === 1) || {};
const j2 = (last.prizes || []).find((p) => p.lvl === 2) || {};
const modeLines = ["engine", "user-v1", "user-v2"].map((k) => {
  const m = period?.modes?.[k];
  if (!m) return "";
  const name = { engine: "引擎模式", "user-v1": "规则 v1", "user-v2": "规则 v2" }[k];
  return name + "：单式 " + m.single.text + "；7+2 " + fmt(m.sevenTwo.red) + " + " + fmt(m.sevenTwo.blue);
}).filter(Boolean);


const btLine = bt?.variants
  ? ["engine", "user-v1", "user-v2", "random"].map((k) => {
      const v = bt.variants[k];
      if (!v) return "";
      const nm = { engine: "引擎", "user-v1": "规则v1", "user-v2": "规则v2", random: "随机" }[k];
      return nm + " " + (v.avgRedHits ?? 0).toFixed(2) + "红/" + (100 * (v.blueHitRate || 0)).toFixed(1) + "%蓝/" + (v.returnRatePct ?? 0).toFixed(1) + "%";
    }).filter(Boolean).join("、")
  : "（回测归档缺失）";

const ev = prob.evPer2 ?? 0.9814;
const promoOn = period && Number(period.issue) >= 2026128 && Number(period.issue) <= 2026145;

const text = [
  "【上期回顾】第 " + last.issue + " 期开奖 " + fmt(red) + " + " + pad(last.blue) + "。和值 " + sum + "、跨度 " + span + "、奇偶 " + odd + ":" + (6 - odd) + "、三区 " + zones.join(":") + "。" + (last.sales ? "销售额 " + yi(last.sales) + "，奖池 " + yi(last.pool) + "，一等奖 " + (j1.wins ?? "—") + " 注（单注 " + (j1.money ? (j1.money / 1e4).toFixed(1) + " 万元" : "—") + "）。" : "销售额/奖池待官方发布。"),
  "【形态观察】奇偶 " + odd + ":" + (6 - odd) + " 出现频率在历史上约 " + ((stats?.oddEven || []).find((x) => x.pattern === odd + ":" + (6 - odd))?.rate * 100 || 0).toFixed(1) + "%，三区 " + zones.join(":") + " 属" + (zones.filter((z) => z > 0).length === 3 ? "三区都有号" : "有断区") + "形态；与再上期重号 " + (draws.length > 1 ? (() => { const prev = new Set(draws[draws.length - 2].red); return red.filter((r) => prev.has(r)).length; })() : "—") + " 个。",
  "【下期号码】\n" + (modeLines.length ? modeLines.map((l) => "· " + l).join("\n") : "归档缺失"),
  "【规则校验】近 100 期最热号 " + (() => {
    const cnt = {}; for (let i = Math.max(0, draws.length - 100); i < draws.length; i++) for (const r of draws[i].red) cnt[r] = (cnt[r] || 0) + 1;
    let hot = 1, best = -1; for (let x = 1; x <= 33; x++) if ((cnt[x] || 0) > best) { best = cnt[x] || 0; hot = x; }
    return hot + "（" + best + " 次）";
  })() + "；最新遗漏 ≥15 期的红球：" + (() => {
    const lastSeen = {}; for (let i = draws.length - 1; i >= 0; i--) for (const r of draws[i].red) if (lastSeen[r] === undefined) lastSeen[r] = i;
    const out = []; for (let x = 1; x <= 33; x++) { const om = lastSeen[x] === undefined ? draws.length : draws.length - 1 - lastSeen[x]; if (om >= 15) out.push(x + "(" + om + "期)"); }
    return out.length ? out.join("、") : "无";
  })() + "。",
  "【回测口径】最近 300 期单式（固定奖金口径）：" + btLine + "。差异在抽样误差内，不构成能力证据。",
  "【风险提示】每 2 元长期期望回报约 " + ev.toFixed(2) + " 元（返奖率约 49%）。双色球各期独立同分布，任何选号方法都不改变单注中奖概率；派奖期单票 ≥20 元可享六等奖翻番。" + (promoOn ? "本期处于 2026 年 12 亿派奖期。" : "") + "请理性购彩、量力而行，未满 18 周岁不得购买。"
].join("\n\n");

const stamp = new Date().toISOString();
const issue = period?.issue || last.issue;
if (periodPath) fs.writeFileSync(periodPath.replace(/\.json$/, ".ai.md"), "# 第 " + issue + " 期 · 自动分析（规则版）\n\n生成: " + stamp + "\n\n" + text + "\n", "utf8");
fs.mkdirSync(REPORTS, { recursive: true });
fs.appendFileSync(path.join(REPORTS, "ai-notes.md"), "\n## 第 " + issue + " 期 · " + stamp + "（规则版）\n\n" + text + "\n", "utf8");

// 重建 data/ai-notes.js
const idx = buildNotesIndex(DATA);
console.log("[note_gen] 已生成第 " + issue + " 期分析（规则版），归档 " + idx.items.length + " 条");
