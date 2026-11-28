#!/usr/bin/env node
/**
 * 双色球历史开奖数据抓取器
 * 数据源 1: 中国福利彩票发行管理中心官方 API (cwl.gov.cn) —— 2013-01-01 至今, 含销售额/奖池/中奖明细
 * 数据源 2: 500.com 历史开奖图表 —— 用于补全 2011-2012 (官方 API 已不提供该区间)
 * 输出: data/history.json, data/history.js (window.__SSQ_DATA__), data/meta.json
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DATA = path.join(ROOT, "data");
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function req(url, headers, tries = 4) {
  let lastErr;
  for (let i = 0; i < tries; i++) {
    try {
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), 25000);
      const res = await fetch(url, { headers: { "User-Agent": UA, ...headers }, signal: ctl.signal });
      clearTimeout(timer);
      const buf = Buffer.from(await res.arrayBuffer());
      if (!res.ok) throw new Error("HTTP " + res.status);
      return buf;
    } catch (e) {
      lastErr = e;
      await sleep(800 * (i + 1));
    }
  }
  throw lastErr;
}

const CWL = "https://www.cwl.gov.cn/cwl_admin/front/cwlkj/search/kjxx/findDrawNotice";
const CWL_H = { Referer: "https://www.cwl.gov.cn/ygkj/wqkjgg/", Accept: "application/json, text/javascript, */*; q=0.01", "Accept-Language": "zh-CN,zh;q=0.9" };

function ymd(d) { const p = (n) => String(n).padStart(2, "0"); return d.getFullYear() + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate()); }

function parseDate(s) {
  const m = String(s).match(/(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (!m) return null;
  return m[1] + "-" + String(m[2]).padStart(2, "0") + "-" + String(m[3]).padStart(2, "0");
}

// 官方对未上传明细的字段会填 "_" 或 "-", 归一为 null, 防止 NaN 进入数据
function numOrNull(v, def = null) {
  const s = String(v ?? "").trim().replace(/,/g, "");
  if (!s || s === "_" || s === "-") return def;
  const n = Number(s);
  return Number.isFinite(n) ? n : def;
}

function normCwl(it) {
  const red = String(it.red || "").split(",").map((x) => Number(x)).filter((n) => n >= 1 && n <= 33);
  const blue = Number(it.blue);
  const prizes = Array.isArray(it.prizegrades) ? it.prizegrades.map((g) => ({
    lvl: Number(g.type),
    wins: numOrNull(g.typenum, 0),
    money: numOrNull(g.typemoney, 0),
  })) : [];
  return {
    issue: String(it.code),
    date: parseDate(it.date),
    week: it.week || "",
    red: red.slice().sort((a, b) => a - b),
    blue: blue >= 1 && blue <= 16 ? blue : null,
    sales: numOrNull(it.sales),
    pool: numOrNull(it.poolmoney),
    addMoney: numOrNull(it.addmoney2, 0),
    provinces: String(it.content || "").trim(),
    prizes,
    note: String(it.prizeSpecialInfo || "").trim(),
  };
}

async function cwlYearOnce(year) {
  const out = [];
  let page = 1, total = Infinity;
  while (out.length < total && page <= 6) {
    const qs = new URLSearchParams({
      name: "ssq", issueCount: "", issueStart: "", issueEnd: "",
      dayStart: year + "-01-01", dayEnd: year + "-12-31",
      pageNo: String(page), pageSize: "100", week: "", systemType: "PC",
    });
    const buf = await req(CWL + "?" + qs.toString(), CWL_H);
    const txt = buf.toString("utf8");
    let j;
    try { j = JSON.parse(txt); } catch { throw new Error("cwl non-JSON for " + year + " page " + page + ": " + txt.slice(0, 120)); }
    total = Number(j.total) || 0;
    const items = Array.isArray(j.result) ? j.result : [];
    for (const it of items) { const n = normCwl(it); if (n.issue && n.red.length === 6 && n.blue) out.push(n); }
    if (items.length === 0) break;
    page++;
    await sleep(350);
  }
  return out;
}

// 年度抓取失败会严重破坏数据集: 每年最多重试 4 次, 全部失败才抛出
async function cwlYear(year) {
  let last;
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      const rows = await cwlYearOnce(year);
      if (rows.length >= 100) return rows;
      last = new Error("数据过少 (" + rows.length + " 条)");
    } catch (e) { last = e; }
    await sleep(1200 * attempt);
  }
  throw last || new Error("抓取失败");
}

async function backfill500(start, end) {
  const url = "https://datachart.500.com/ssq/history/newinc/history.php?start=" + start + "&end=" + end;
  const buf = await req(url, { Referer: "https://datachart.500.com/ssq/history/history.shtml" });
  let html = buf.toString("utf8");
  if (!/<td class="t_cfont2">/.test(html)) html = new TextDecoder("gbk").decode(buf);
  html = html.replace(/<!--[\s\S]*?-->/g, ""); // 去掉 <!--<td>行号</td>--> 注释, 否则列会错位
  const rows = html.match(/<tr class="t_tr1">[\s\S]*?<\/tr>/g) || [];
  const out = [];
  for (const row of rows) {
    const tds = [...row.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map((m) => m[1].replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim());
    if (tds.length < 9) continue;
    const raw = tds[0].replace(/\D/g, "");
    if (!(raw.length === 5 || raw.length === 7)) continue;
    const issue = raw.length === 5 ? "20" + raw : raw;
    const red = tds.slice(1, 7).map((x) => Number(x)).filter((n) => n >= 1 && n <= 33);
    const blue = Number(tds[7]);
    if (red.length !== 6 || !(blue >= 1 && blue <= 16)) continue;
    const date = parseDate(tds[tds.length - 1]);
    out.push({ issue, date, week: "", red: red.sort((a, b) => a - b), blue, sales: null, pool: null, addMoney: 0, provinces: "", prizes: [], note: "" });
  }
  return out;
}

function validate(draws) {
  const seen = new Map();
  const bad = [];
  for (const d of draws) {
    if (!/^\d{7}$/.test(d.issue)) bad.push(["issue", d.issue]);
    if (d.red.length !== 6) bad.push(["redCount", d.issue]);
    if (new Set(d.red).size !== 6) bad.push(["redDup", d.issue]);
    if (!(d.blue >= 1 && d.blue <= 16)) bad.push(["blue", d.issue]);
    if (!d.date) bad.push(["date", d.issue]);
    if (seen.has(d.issue)) bad.push(["dupIssue", d.issue]);
    seen.set(d.issue, d);
  }
  return bad;
}

const main = async () => {
  fs.mkdirSync(DATA, { recursive: true });
  const nowYear = new Date().getFullYear();
  let draws = [];
  const failedYears = [];
  console.log("[1/3] 抓取官方 API 2013.." + nowYear);
  for (let y = 2013; y <= nowYear; y++) {
    try {
      const rows = await cwlYear(y);
      console.log("  " + y + ": " + rows.length + " 期");
      draws.push(...rows);
    } catch (e) {
      failedYears.push(y);
      console.error("  " + y + " 失败: " + e.message);
    }
    await sleep(400);
  }
  console.log("[2/3] 补全 2011-2012 (500.com)");
  try {
    const old = await backfill500("11001", "12154");
    console.log("  补全 " + old.length + " 期");
    draws.push(...old);
    if (old.length < 300) failedYears.push("2011-2012");
  } catch (e) { failedYears.push("2011-2012"); console.error("  补全失败: " + e.message); }
  if (failedYears.length) console.error("⚠️ 本次失败区间: " + JSON.stringify(failedYears) + " (将用旧数据补齐)");

  const bad = validate(draws);
  const fresh = [...new Map(draws.map((d) => [d.issue, d])).values()].sort((a, b) => a.issue.localeCompare(b.issue));

  // —— 与旧数据集合并, 任何"本次没抓到"的期都保留旧记录, 绝不让数据缩水 ——
  const histPath = path.join(DATA, "history.json");
  let prev = null;
  try { prev = JSON.parse(fs.readFileSync(histPath, "utf8")); } catch {}
  const byIssue = new Map();
  if (prev && Array.isArray(prev.draws)) for (const d of prev.draws) byIssue.set(d.issue, d);
  const prevCount = byIssue.size;
  for (const d of fresh) byIssue.set(d.issue, d);
  const uniq = [...byIssue.values()].sort((a, b) => a.issue.localeCompare(b.issue));

  // —— 守卫: 合并后仍显著少于旧数据 => 说明抓取异常, 保留旧文件并退出非 0 ——
  if (prevCount > 0 && uniq.length < prevCount - 5) {
    fs.writeFileSync(path.join(DATA, "history.rejected.json"), JSON.stringify({ updatedAt: new Date().toISOString(), count: uniq.length, prevCount, failedYears, draws: uniq }), "utf8");
    console.error("FATAL: 合并后仅 " + uniq.length + " 期, 少于已有的 " + prevCount + " 期, 拒绝覆盖。已写入 data/history.rejected.json 供排查。失败年份: " + JSON.stringify(failedYears));
    process.exit(2);
  }

  const issues = uniq.map((d) => d.issue);
  const gapCheck = [];
  for (let i = 1; i < issues.length; i++) {
    const a = Number(issues[i - 1]), b = Number(issues[i]);
    if (Math.floor(b / 1000) === Math.floor(a / 1000) && b - a !== 1) gapCheck.push(issues[i - 1] + "->" + issues[i]);
  }

  // —— 备份上一版, 保留最近 10 份 ——
  try {
    if (prev) {
      const bdir = path.join(DATA, ".backup");
      fs.mkdirSync(bdir, { recursive: true });
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      fs.writeFileSync(path.join(bdir, "history-" + stamp + ".json"), JSON.stringify(prev), "utf8");
      const files = fs.readdirSync(bdir).filter((x) => x.startsWith("history-")).sort();
      for (const old of files.slice(0, Math.max(0, files.length - 10))) fs.unlinkSync(path.join(bdir, old));
    }
  } catch (e) { console.error("备份失败(忽略): " + e.message); }

  const meta = {
    updatedAt: new Date().toISOString(),
    count: uniq.length,
    range: [uniq[0].issue, uniq[uniq.length - 1].issue],
    latest: uniq[uniq.length - 1],
    sources: ["中国福利彩票发行管理中心 cwl.gov.cn (2013-01-01 起, 含销售额/奖池/中奖明细)", "500.com 历史开奖 (2011-2012 补全)"],
    invalid: bad.slice(0, 20),
    issueGaps: gapCheck.slice(0, 20),
    failedYears,
    mergedFrom: prevCount,
  };
  const payload = { updatedAt: meta.updatedAt, meta, draws: uniq };
  fs.writeFileSync(path.join(DATA, "history.json"), JSON.stringify(payload), "utf8");
  fs.writeFileSync(path.join(DATA, "history.js"), "window.__SSQ_DATA__ = " + JSON.stringify(payload) + ";\n", "utf8");
  fs.writeFileSync(path.join(DATA, "meta.json"), JSON.stringify(meta, null, 2), "utf8");
  console.log("[3/3] 写入完成");
  console.log(JSON.stringify(meta, null, 1));
  if (bad.length) console.log("校验异常:", JSON.stringify(bad.slice(0, 10)));
  if (gapCheck.length) console.log("期号缺口:", JSON.stringify(gapCheck.slice(0, 10)));
};

main().catch((e) => { console.error("FATAL", e); process.exit(1); });
