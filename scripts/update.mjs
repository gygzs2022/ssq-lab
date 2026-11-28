#!/usr/bin/env node
/**
 * 一次性更新管线: 抓取最新开奖 -> 重算推荐/分析
 * 用法: node scripts/update.mjs [--quiet]
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DATA = path.join(ROOT, "data");
const LOG = path.join(DATA, "tracker.log");
const quiet = process.argv.includes("--quiet");

function log(line) {
  const s = "[" + new Date().toISOString() + "] " + line;
  try { fs.appendFileSync(LOG, s + "\n", "utf8"); } catch {}
  if (!quiet) console.log(s);
}

function run(script, args = [], timeoutMs = 180000) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(ROOT, script), ...args], {
      cwd: ROOT, stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
    });
    let out = "", err = "";
    const timer = setTimeout(() => { try { child.kill(); } catch {} }, timeoutMs);
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("close", (code) => { clearTimeout(timer); resolve({ code, out, err }); });
    child.on("error", (e) => { clearTimeout(timer); resolve({ code: -1, out, err: String(e) }); });
  });
}

function readJson(p, fallback = null) {
  try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch { return fallback; }
}

const before = readJson(path.join(DATA, "meta.json"), { latest: { issue: "?" } });
log("开始更新, 当前最新期 " + before.latest.issue);

const f = await run("scripts/fetch_ssq.mjs");
if (f.code !== 0) { log("抓取失败(code=" + f.code + "): " + (f.err || "").slice(-500)); process.exit(1); }

const after = readJson(path.join(DATA, "meta.json"), { latest: { issue: "?" }, count: 0 });
log("抓取完成: " + after.count + " 期, 最新 " + after.latest.issue + " (" + after.latest.date + ")");

let changed = after.latest.issue !== before.latest.issue
  || (before.latest.sales == null && after.latest.sales != null); // 官方补发了销售额/奖金明细
if (changed) {
  log(after.latest.issue !== before.latest.issue
    ? ("发现新开奖: " + before.latest.issue + " -> " + after.latest.issue)
    : ("最新期 " + after.latest.issue + " 官方明细补全, 重算分析"));
  const a = await run("scripts/analyze.mjs");
  if (a.code === 0) {
    log("分析完成, 已生成下期推荐");
    // 大模型出号: 用历史数据生成三模式号码(失败自动回退本地并标记)
    if (process.env.LLM_API_KEY && fs.existsSync(path.join(ROOT, "scripts", "llm_recommend.mjs"))) {
      const r2 = await run("scripts/llm_recommend.mjs", [], 240000);
      log(r2.code === 0 ? "大模型出号完成" : "大模型出号失败(code=" + r2.code + "): " + (r2.err || "").slice(-300));
    }
    // 每期自动分析: 规则版(零成本, 必跑) -> 若配置 LLM_API_KEY 再用大模型覆盖
    if (fs.existsSync(path.join(ROOT, "scripts", "note_gen.mjs"))) {
      const g = await run("scripts/note_gen.mjs", [], 60000);
      log(g.code === 0 ? "规则版分析已生成" : "规则版分析失败(code=" + g.code + "): " + (g.err || "").slice(-300));
    }
    if (process.env.LLM_API_KEY && fs.existsSync(path.join(ROOT, "scripts", "llm_note.mjs"))) {
      const n = await run("scripts/llm_note.mjs", [], 180000);
      log(n.code === 0 ? "AI 点评完成" : "AI 点评失败(code=" + n.code + "): " + (n.err || "").slice(-300));
    }
  } else log("分析失败(code=" + a.code + "): " + (a.err || "").slice(-500));
} else {
  log("无新开奖, 跳过分析");
}

// 吉林政策监控 (每天最多一次)
const jlState = readJson(path.join(DATA, "jilin-state.json"), null);
const lastJl = jlState && jlState.lastRunAt ? Date.parse(jlState.lastRunAt) : 0;
if (Date.now() - lastJl > 20 * 3600 * 1000 && fs.existsSync(path.join(ROOT, "scripts/fetch_jilin.mjs"))) {
  const j = await run("scripts/fetch_jilin.mjs", [], 120000);
  log(j.code === 0 ? "吉林政策监控完成" : "吉林政策监控失败(code=" + j.code + ")");
}

process.exit(0);
