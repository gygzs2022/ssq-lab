#!/usr/bin/env node
/**
 * 每期 AI 点评 (支持 Anthropic 协议 / OpenAI 兼容协议)
 * 环境变量:
 *   LLM_API_KEY   必填; 未配置则跳过(exit 0)
 *   LLM_PROTOCOL  anthropic | openai (默认 openai)
 *   LLM_BASE_URL  anthropic: https://ark.cn-beijing.volces.com/api/plan/v1
 *                 openai:    https://api.deepseek.com
 *   LLM_MODEL     anthropic: ark-code-latest / claude-3-5-sonnet-20241022
 *                 openai:    deepseek-chat
 * 产出: data/periods/<期号>.ai.md (标记"大模型版") + reports/ai-notes.md + data/ai-notes.js
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildNotesIndex } from "./notes-index.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DATA = path.join(ROOT, "data");
const KEY = process.env.LLM_API_KEY || "";
const PROTO = (process.env.LLM_PROTOCOL || "openai").toLowerCase();
const BASE = (process.env.LLM_BASE_URL || "https://api.deepseek.com").replace(/\/$/, "");
const MODEL = process.env.LLM_MODEL || (PROTO === "anthropic" ? "ark-code-latest" : "deepseek-chat");

const readJson = (p, fb = null) => { try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch { return fb; } };
const pad = (n) => String(n).padStart(2, "0");
const fmt = (a) => (a || []).map(pad).join(" ");

if (!KEY) { console.log("[llm_note] 未配置 LLM_API_KEY, 跳过"); process.exit(0); }

const meta = readJson(path.join(DATA, "meta.json"), null);
if (!meta || !meta.latest) { console.error("[llm_note] 缺少 meta.json"); process.exit(0); }
const last = meta.latest;

let period = null, periodPath = null;
try {
  const dir = path.join(DATA, "periods");
  const files = fs.readdirSync(dir).filter((f) => /^\d{7}\.json$/.test(f)).sort();
  if (files.length) { periodPath = path.join(dir, files[files.length - 1]); period = readJson(periodPath, null); }
} catch {}

const modesText = period?.modes
  ? ["engine", "user-v1", "user-v2"].map((k) => {
      const m = period.modes[k];
      if (!m) return "";
      const nm = { engine: "引擎模式", "user-v1": "规则 v1", "user-v2": "规则 v2" }[k];
      return nm + "：2元 " + m.single.text + "；7+2 " + fmt(m.sevenTwo.red) + " + " + fmt(m.sevenTwo.blue);
    }).filter(Boolean).join("\n")
  : "(三模式归档缺失)";

const j1 = (last.prizes || []).find((p) => p.lvl === 1) || {};
const facts = [
  "最新一期: 第 " + last.issue + " 期 " + (last.date || "") + " 开奖 " + fmt(last.red) + " + " + pad(last.blue),
  last.sales ? "销售额 " + (last.sales / 1e8).toFixed(2) + " 亿元; 奖池 " + (last.pool / 1e8).toFixed(2) + " 亿元; 一等奖 " + (j1.wins ?? "?") + " 注, 单注 " + (j1.money ? (j1.money / 1e4).toFixed(1) + " 万元" : "待公布") : "销售额/奖池: 官方未发布",
  "下期期号: " + (period?.issue || "未知") + " (" + (period?.date || "") + ")",
  modesText,
].join("\n");

const prompt = [
  "你是严谨的彩票数据分析助手。请根据下面事实写一段 180-260 字的中文分析, 结构为 4 段(每段一行, 以【标题】开头):",
  "【上期回顾】复述开奖号码与关键数据; 【号码解读】结合和值/奇偶/区间等形态给出中性观察; 【下期参考】列出三种模式的下期号码(单式 2 元 / 7+2 28 元); 【风险提示】",
  "硬性要求: 不得承诺中奖, 不得使用'必中/稳赚/内幕/规律预测'等词; 明确双色球每期独立、任何选号不改变单注中奖概率(1/17,721,088), 每 2 元长期期望约 0.98 元; 只使用给定事实, 不编造数据; 结尾提示理性购彩、未成年禁止购买。",
  "",
  facts,
].join("\n");

const ctl = new AbortController();
const timer = setTimeout(() => ctl.abort(), 150000);
try {
  let text = "";
  if (PROTO === "anthropic") {
    const res = await fetch(BASE + "/messages", {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": KEY, "anthropic-version": "2023-06-01" },
      body: JSON.stringify({ model: MODEL, max_tokens: 4096, thinking: { type: "disabled" }, messages: [{ role: "user", content: prompt }] }),
      signal: ctl.signal,
    });
    const j = await res.json();
    const blocks = Array.isArray(j?.content) ? j.content : [];
    text = blocks.filter((b) => b && b.type === "text").map((b) => b.text).join("\n").trim();
    if (!text && !res.ok) text = "";
    if (!res.ok) console.error("[llm_note] HTTP " + res.status + ": " + JSON.stringify(j).slice(0, 300));
  } else {
    const res = await fetch(BASE + "/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + KEY },
      body: JSON.stringify({ model: MODEL, messages: [{ role: "user", content: prompt }], temperature: 0.6, max_tokens: 900 }),
      signal: ctl.signal,
    });
    const j = await res.json();
    text = (j?.choices?.[0]?.message?.content || "").trim();
    if (!res.ok) console.error("[llm_note] HTTP " + res.status + ": " + JSON.stringify(j).slice(0, 300));
  }
  if (!text) { console.error("[llm_note] 返回为空, 保留规则版"); process.exit(0); }

  const stamp = new Date().toISOString();
  const issue = period?.issue || last.issue;
  if (periodPath) {
    fs.writeFileSync(periodPath.replace(/\.json$/, ".ai.md"), "# 第 " + issue + " 期 · AI 点评（大模型版）\n\n生成: " + stamp + "\n模型: " + MODEL + "\n\n" + text + "\n", "utf8");
  }
  fs.mkdirSync(path.join(ROOT, "reports"), { recursive: true });
  fs.appendFileSync(path.join(ROOT, "reports", "ai-notes.md"), "\n## 第 " + issue + " 期 · " + stamp + "（大模型版 / " + MODEL + "）\n\n" + text + "\n", "utf8");
  const idx = buildNotesIndex(DATA);
  console.log("[llm_note] 已生成大模型点评 (" + text.length + " 字, " + MODEL + "), 归档 " + idx.items.length + " 条");
} catch (e) {
  console.error("[llm_note] 调用失败(保留规则版): " + e.message);
} finally { clearTimeout(timer); }
