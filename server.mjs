#!/usr/bin/env node
/**
 * 双色球数据研究站 —— 本地服务 + 自动跟踪器
 * - 静态服务: http://127.0.0.1:8788
 * - 自动跟踪: 每周二/四/日 21:15 开奖后高频轮询官方 API, 发现新期号即抓取全量并重算推荐
 * - 其余时间: 每 10 分钟轻量探测一次
 * 启动: node server.mjs   (或双击 start.bat)
 */
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)));
// 容器化部署: 用 DATA_DIR 挂载卷; 默认监听 0.0.0.0 以便局域网访问
const DATA = path.resolve(process.env.DATA_DIR || path.join(ROOT, "data"));
const PORT = Number(process.env.PORT || 8788);
const HOST = process.env.HOST || "0.0.0.0";
const LOG = path.join(DATA, "tracker.log");
const NOTIFY = process.env.NOTIFY_WEBHOOK || "";      // 可选: 更新后 POST 推送 (ntfy / ServerChan / 自建)
const REFRESH_TOKEN = process.env.REFRESH_TOKEN || ""; // 可选: /api/refresh 需要 ?token=

const state = {
  startedAt: new Date().toISOString(),
  lastProbe: null,
  lastUpdate: null,
  latestIssue: null,
  latestDate: null,
  updating: false,
  updateCount: 0,
  errors: 0,
  jilin: null,
};

function log(line) {
  const s = "[" + new Date().toISOString() + "] " + line;
  try { fs.mkdirSync(DATA, { recursive: true }); fs.appendFileSync(LOG, s + "\n", "utf8"); } catch {}
  console.log(s);
}
function readJson(p, fallback = null) {
  try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch { return fallback; }
}
function shanghaiNow() {
  const s = new Date().toLocaleString("en-US", { timeZone: "Asia/Shanghai" });
  return new Date(s);
}
function isDrawWindow(d) {
  const day = d.getDay(); // 0=Sun 2=Tue 4=Thu
  if (!(day === 0 || day === 2 || day === 4)) return false;
  const m = d.getHours() * 60 + d.getMinutes();
  return m >= 21 * 60 + 40 && m <= 23 * 60 + 40; // 开奖日 21:40 起每 60 秒探测(此前不探测)
}

const MIME = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8", ".png": "image/png",
  ".css": "text/css; charset=utf-8", ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".ico": "image/x-icon",
  ".md": "text/markdown; charset=utf-8", ".txt": "text/plain; charset=utf-8",
  ".woff2": "font/woff2", ".map": "application/json",
};

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "Access-Control-Allow-Origin": "*" });
  res.end(body);
}

// ================= 站内对话 + 购彩台账 (手机端可用) =================
const CHAT_FILE = path.join(DATA, "chat.json");
const LEDGER_FILE = path.join(DATA, "ledger.json");
const LLM_KEY = process.env.LLM_API_KEY || "";
const LLM_PROTO = (process.env.LLM_PROTOCOL || "anthropic").toLowerCase();
const LLM_BASE = (process.env.LLM_BASE_URL || "https://ark.cn-beijing.volces.com/api/plan/v1").replace(/\/$/, "");
const LLM_MODEL = process.env.LLM_MODEL || "ark-code-latest";

const CHAT_SYSTEM = [
  "你是“双色球数据研究站”的站内助手，服务对象是站长本人。",
  "要求：",
  "1) 只依据我提供的站内数据回答，不编造开奖号/奖池/中奖记录；数据缺了就直说；",
  "2) 用户会让你记录购彩信息（哪期买了多少钱、多少注、买哪个模式、是否中奖），你应确认理解并把关键字段复述一遍，提示他确认后写入台账；不要自己伪造台账数据；",
  "3) 涉及预测时明确：双色球各期独立同分布，任何选号不改变单注中奖概率（1/17,721,088），每 2 元长期期望约 0.98 元；不得使用“必中/稳赚/内幕”等词；",
  "4) 中文回答，简洁，通常 120-300 字，可用短列表；不要输出 Markdown 表格以外的复杂格式；",
  "5) 结尾如涉及投注，提醒理性购彩、量入为出。",
].join("\n");

function readBody(req, limit = 256 * 1024) {
  return new Promise((resolve, reject) => {
    let buf = "", size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > limit) { reject(new Error("payload too large")); req.destroy(); return; }
      buf += c;
    });
    req.on("end", () => { try { resolve(buf ? JSON.parse(buf) : {}); } catch { reject(new Error("invalid json")); } });
    req.on("error", reject);
  });
}

function newestPeriod() {
  try {
    const dir = path.join(DATA, "periods");
    const files = fs.readdirSync(dir).filter((f) => /^\d{7}\.json$/.test(f)).sort();
    return files.length ? readJson(path.join(dir, files[files.length - 1]), null) : null;
  } catch { return null; }
}

function ledgerData() {
  const d = readJson(LEDGER_FILE, null) || { entries: [] };
  if (!Array.isArray(d.entries)) d.entries = [];
  return d;
}

function ledgerSummary() {
  const d = ledgerData();
  const entries = d.entries.slice().sort((a, b) => String(a.issue).localeCompare(String(b.issue)));
  let spend = 0, win = 0, bets = 0;
  const byMode = {}, byMonth = {}, series = [];
  let cum = 0;
  for (const e of entries) {
    const a = Number(e.amount) || 0, w = Number(e.win) || 0, b = Number(e.bets) || 0;
    spend += a; win += w; bets += b;
    const m = e.mode || "engine";
    byMode[m] = byMode[m] || { count: 0, spend: 0, win: 0, bets: 0 };
    byMode[m].count++; byMode[m].spend += a; byMode[m].win += w; byMode[m].bets += b;
    const mon = (e.date && /^\d{4}-\d{2}/.test(String(e.date))) ? String(e.date).slice(0, 7) : "未定日期";
    byMonth[mon] = byMonth[mon] || { count: 0, spend: 0, win: 0 };
    byMonth[mon].count++; byMonth[mon].spend += a; byMonth[mon].win += w;
    const pnl = w - a;
    cum += pnl;
    series.push({ issue: e.issue, mode: m, bets: b, amount: a, win: w, pnl, cum: Math.round(cum * 100) / 100 });
  }
  const pnl = win - spend;
  let best = null, worst = null;
  for (const s of series) {
    if (!best || s.pnl > best.pnl) best = s;
    if (!worst || s.pnl < worst.pnl) worst = s;
  }
  return {
    count: entries.length, spend, win, pnl,
    roi: spend > 0 ? pnl / spend * 100 : 0,
    bets,
    avgSpend: entries.length ? spend / entries.length : 0,
    avgBets: entries.length ? bets / entries.length : 0,
    byMode, byMonth, series,
    best, worst,
    recent: entries.slice(-8),
  };
}

// 按该期实际开奖, 自动算出三模式推荐的中奖金额(供台账“自动填入”)
function suggestWin(issue) {
  const hist = readJson(path.join(DATA, "history.json"), null);
  const draw = (hist?.draws || []).find((x) => String(x.issue) === String(issue));
  const p = readJson(path.join(DATA, "periods", issue + ".json"), null);
  if (!draw || !p) return null;
  // 兼容旧归档: 仅有顶层 single/sevenTwo 时按 engine 模式结算
  const modes = p.modes || (p.single && p.sevenTwo ? { engine: { single: p.single, sevenTwo: p.sevenTwo } } : null);
  if (!modes) return null;
  const lvl = (r, b) => (r === 6 && b ? 1 : r === 6 ? 2 : r === 5 && b ? 3 : r === 5 || (r === 4 && b) ? 4 : r === 4 || (r === 3 && b) ? 5 : b ? 6 : 0);
  const money = (L) => {
    const g = (draw.prizes || []).find((x) => x.lvl === L);
    if (g && g.money) return g.money;
    return L === 6 ? 5 : L === 5 ? 10 : L === 4 ? 200 : L === 3 ? 3000 : 0;
  };
  const out = {};
  for (const k of ["engine", "user-v1", "user-v2"]) {
    const m = modes[k];
    if (!m) continue;
    const s = m.single, hits = s.red.filter((x) => draw.red.includes(x)).length, bh = s.blue === draw.blue;
    let pay7 = 0;
    for (const c of (m.sevenTwo.combos || [])) {
      const r = c.red.filter((x) => draw.red.includes(x)).length;
      pay7 += money(lvl(r, c.blue === draw.blue));
    }
    out[k] = { single: { payout: money(lvl(hits, bh)), level: lvl(hits, bh), hits, blue: bh }, sevenTwo: { payout: pay7, cost: 28 } };
  }
  return { issue: String(draw.issue), red: draw.red, blue: draw.blue, modes: out };
}

function chatContext() {
  const meta = readJson(path.join(DATA, "meta.json"), null);
  const p = newestPeriod();
  const led = ledgerSummary();
  const lines = [];
  if (meta?.latest) {
    const l = meta.latest;
    lines.push("最新开奖: 第 " + l.issue + " 期 " + (l.date || "") + " " + (l.red || []).map((x) => String(x).padStart(2, "0")).join(" ") + " + " + String(l.blue).padStart(2, "0") + (l.sales ? "；销售额 " + (l.sales / 1e8).toFixed(2) + " 亿，奖池 " + (l.pool / 1e8).toFixed(2) + " 亿" : ""));
  }
  if (p?.modes) {
    lines.push("下期 " + p.issue + " (" + (p.date || "") + ") 三模式:");
    for (const k of ["engine", "user-v1", "user-v2"]) {
      const m = p.modes[k];
      if (!m) continue;
      const nm = { engine: "引擎", "user-v1": "规则v1", "user-v2": "规则v2" }[k];
      lines.push("- " + nm + ": 2元 " + m.single.text + "；7+2 " + (m.sevenTwo.red || []).map((x) => String(x).padStart(2, "0")).join(" ") + " + " + (m.sevenTwo.blue || []).map((x) => String(x).padStart(2, "0")).join(" "));
    }
  }
  lines.push("购彩台账: 记录 " + led.count + " 期, 累计投入 " + led.spend + " 元, 累计中奖 " + led.win + " 元, 盈亏 " + led.pnl + " 元, 总注数 " + led.bets);
  if (led.recent.length) lines.push("最近记录: " + led.recent.map((e) => e.issue + "(" + (e.mode || "engine") + ") 投入" + e.amount + "/中奖" + (e.win || 0)).join("; "));
  return lines.join("\n");
}

async function callLLM(messages, extraSystem) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 100000);
  try {
    const system = CHAT_SYSTEM + (extraSystem ? "\n\n【站内数据】\n" + extraSystem : "");
    if (LLM_PROTO === "anthropic") {
      const r = await fetch(LLM_BASE + "/messages", {
        method: "POST",
        headers: { "content-type": "application/json", "x-api-key": LLM_KEY, "anthropic-version": "2023-06-01" },
        body: JSON.stringify({ model: LLM_MODEL, max_tokens: 2048, thinking: { type: "disabled" }, system, messages }),
        signal: ctl.signal,
      });
      const j = await r.json();
      if (!r.ok) throw new Error("LLM HTTP " + r.status + ": " + JSON.stringify(j).slice(0, 200));
      return (j.content || []).filter((b) => b && b.type === "text").map((b) => b.text).join("\n").trim();
    }
    const r = await fetch(LLM_BASE + "/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + LLM_KEY },
      body: JSON.stringify({ model: LLM_MODEL, messages: [{ role: "system", content: system }, ...messages], max_tokens: 1200, temperature: 0.5 }),
      signal: ctl.signal,
    });
    const j = await r.json();
    if (!r.ok) throw new Error("LLM HTTP " + r.status + ": " + JSON.stringify(j).slice(0, 200));
    return (j.choices?.[0]?.message?.content || "").trim();
  } finally { clearTimeout(timer); }
}

// 从对话里自动识别购彩记录: "131期买了2注单式共4元, 没中"
function autoRecord(text) {
  let issue = null;
  const m7 = text.match(/(?:^|[^0-9])(20\d{5})(?![0-9])/);
  if (m7) issue = m7[1];
  else {
    const m3 = text.match(/(\d{1,3})\s*期/);
    if (m3) issue = "2026" + String(m3[1]).padStart(3, "0");
  }
  if (!issue) return null;
  const betsM = text.match(/(\d+)\s*(?:注|倍)/);
  const amtM = text.match(/(\d+(?:\.\d+)?)\s*(?:元|块)/g);
  if (!betsM && !amtM) return null;
  const totalM = text.match(/(?:共|合计|总计|投入|花了?)\s*(\d+(?:\.\d+)?)\s*(?:元|块)/);
  let amount = 0;
  if (totalM) amount = Number(totalM[1]);
  else if (amtM) amount = Number(String(amtM[amtM.length - 1]).replace(/[^0-9.]/g, ""));
  const bets = betsM ? Number(betsM[1]) : 0;
  if (!amount && bets) amount = bets * 2;
  let win = 0;
  const winM = text.match(/中(?:了)?\s*(\d+(?:\.\d+)?)\s*(?:元|块)/);
  if (winM) win = Number(winM[1]);
  let mode = "engine";
  if (/规则\s*v?1|v1/i.test(text)) mode = "user-v1";
  else if (/规则\s*v?2|v2/i.test(text)) mode = "user-v2";
  else if (/混合|自选/.test(text)) mode = "mixed";
  const d = ledgerData();
  const entry = {
    id: "L" + Date.now(), issue, date: "", mode, bets, amount, win,
    note: text.slice(0, 120), ts: new Date().toISOString(), auto: true,
  };
  d.entries = d.entries.filter((x) => !(x.issue === entry.issue && x.mode === entry.mode));
  d.entries.push(entry);
  d.entries.sort((a, b) => String(a.issue).localeCompare(String(b.issue)));
  fs.mkdirSync(DATA, { recursive: true });
  fs.writeFileSync(LEDGER_FILE, JSON.stringify({ updatedAt: new Date().toISOString(), entries: d.entries }, null, 1), "utf8");
  return entry;
}

function chatLogData() {
  const d = readJson(CHAT_FILE, null) || { messages: [] };
  if (!Array.isArray(d.messages)) d.messages = [];
  return d;
}
function saveChatLog(d) { fs.mkdirSync(DATA, { recursive: true }); fs.writeFileSync(CHAT_FILE, JSON.stringify({ updatedAt: new Date().toISOString(), messages: d.messages.slice(-200) }, null, 1), "utf8"); }

// 简易限流: 每小时最多 40 条对话
const chatHits = new Map();
function chatRateOk(ip) {
  const now = Date.now();
  const arr = (chatHits.get(ip) || []).filter((t) => now - t < 3600 * 1000);
  if (arr.length >= 40) return false;
  arr.push(now); chatHits.set(ip, arr);
  return true;
}

// ---------- 地区识别: 按访问者 IP 自动选择省级数据源 ----------
const REGIONS_FILE = path.join(ROOT, "config", "regions.json");
const REGION_GEO_TTL = 6 * 3600 * 1000;
const REGION_GEO_MAX = 500;
const regionGeoCache = new Map(); // ip -> { ts, geo }
const PROVINCE_SUFFIXES = ["壮族自治区", "回族自治区", "维吾尔自治区", "特别行政区", "自治区", "省", "市"];

function normProvinceName(raw) {
  let s = String(raw || "").trim();
  if (!s) return "";
  for (const suf of PROVINCE_SUFFIXES) {
    if (s.length > suf.length && s.endsWith(suf)) { s = s.slice(0, -suf.length); break; }
  }
  return s;
}
function isPrivateIp(ip) {
  const s = String(ip || "").trim();
  if (!s) return true;
  if (s === "::1" || s.toLowerCase() === "localhost") return true;
  if (/^f[cd][0-9a-f:]*$/i.test(s) || /^fe80:/i.test(s)) return true;
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s);
  if (!m) return !/^[0-9a-f:.]+$/i.test(s); // 合法 IPv6 视为公网
  const a = Number(m[1]), b = Number(m[2]);
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 192 && b === 168) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 169 && b === 254) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}
function maskIp(ip) {
  const s = String(ip || "");
  const m = /^(\d{1,3})\.(\d{1,3})\./.exec(s);
  if (m) return m[1] + "." + m[2] + ".*.*";
  const parts = s.split(":");
  return parts.slice(0, 2).join(":") + ":*";
}
function clientIp(req) {
  const xff = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim();
  return (xff || String(req.socket.remoteAddress || "")).replace(/^::ffff:/, "");
}
function loadRegionsConfig() {
  const cfg = readJson(REGIONS_FILE, null);
  if (!cfg || !Array.isArray(cfg.regions) || cfg.regions.length === 0) return null;
  return cfg;
}
async function geoLookup(ip, geoApi) {
  const now = Date.now();
  const hit = regionGeoCache.get(ip);
  if (hit && now - hit.ts < REGION_GEO_TTL) return hit.geo;
  const url = String(geoApi || "http://ip-api.com/json/{ip}?lang=zh-CN&fields=status,country,regionName")
    .replace("{ip}", encodeURIComponent(ip));
  let geo = null;
  try {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 4000);
    const r = await fetch(url, { signal: ac.signal, headers: { "User-Agent": "ssq-lab/region" } });
    clearTimeout(timer);
    const j = await r.json();
    if (j && (j.status === "success" || j.regionName)) {
      geo = { country: j.country || "", region: normProvinceName(j.regionName || j.region || "") };
    }
  } catch {}
  if (regionGeoCache.size > REGION_GEO_MAX) regionGeoCache.clear();
  regionGeoCache.set(ip, { ts: now, geo });
  return geo;
}
async function resolveRegion(req, url, cfg) {
  const defaultRegion = cfg.default || cfg.monitored || "吉林";
  const monitored = process.env.REGION || cfg.monitored || defaultRegion;
  const regions = cfg.regions.map((r) => ({ name: r.name, official: Array.isArray(r.official) ? r.official : [] }));
  const base = { ok: true, monitored, defaultRegion, autoDetect: cfg.autoDetect !== false, regions };
  const names = regions.map((r) => r.name);
  let ip = clientIp(req);
  // 内网访问时允许 ?ip= 覆盖，方便自测与反向代理前的定位
  const override = (url.searchParams.get("ip") || "").trim().slice(0, 64);
  if (override && isPrivateIp(ip) && !isPrivateIp(override)) ip = override;
  if (!ip || isPrivateIp(ip)) {
    return { ...base, auto: false, region: defaultRegion, ip: maskIp(ip), detected: "", reason: "private-ip", message: "当前为局域网 / 内网访问，使用默认地区" };
  }
  if (cfg.autoDetect === false) {
    return { ...base, auto: false, region: defaultRegion, ip: maskIp(ip), detected: "", reason: "auto-disabled" };
  }
  const geo = await geoLookup(ip, cfg.geoApi);
  if (!geo || !geo.region) {
    return { ...base, auto: false, region: defaultRegion, ip: maskIp(ip), detected: "", reason: "geo-failed", message: "IP 归属地查询失败，使用默认地区" };
  }
  if (geo.country && !/中国/.test(geo.country)) {
    return { ...base, auto: true, region: defaultRegion, ip: maskIp(ip), detected: geo.region, country: geo.country, reason: "outside-cn", message: "检测到境外访问，使用默认地区" };
  }
  const matched = names.find((n) => n === geo.region) || names.find((n) => n.includes(geo.region) || geo.region.includes(n));
  if (matched) {
    return { ...base, auto: true, region: matched, ip: maskIp(ip), detected: geo.region, country: geo.country || "中国", reason: "detected", message: "已按 IP 自动识别为 " + matched };
  }
  return { ...base, auto: false, region: defaultRegion, ip: maskIp(ip), detected: geo.region, country: geo.country || "", reason: "unmatched", message: "识别到「" + geo.region + "」，暂无对应省级配置，使用默认地区" };
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://127.0.0.1:" + PORT);
  let p = decodeURIComponent(url.pathname);

  if (p === "/api/status") {
    const meta = readJson(path.join(DATA, "meta.json"), null);
    const jl = readJson(path.join(DATA, "jilin.json"), null);
    return sendJson(res, 200, {
      ...state,
      latestIssue: meta?.latest?.issue ?? state.latestIssue,
      latestDate: meta?.latest?.date ?? state.latestDate,
      count: meta?.count ?? null,
      nextProbeInSec: state.nextProbeInSec ?? null,
      jilinLastCheck: jl?.updatedAt ?? null,
      logTail: tailLog(12),
    });
  }
  if (p === "/healthz") return sendJson(res, 200, { ok: true, ts: Date.now(), latestIssue: state.latestIssue });
  if (p === "/api/region") {
    const cfg = loadRegionsConfig();
    if (!cfg) return sendJson(res, 200, { ok: false, auto: false, region: "吉林", defaultRegion: "吉林", regions: [], reason: "no-config", message: "缺少 config/regions.json" });
    try {
      return sendJson(res, 200, await resolveRegion(req, url, cfg));
    } catch (e) {
      return sendJson(res, 200, { ok: false, auto: false, region: cfg.default || "吉林", defaultRegion: cfg.default || "吉林", regions: [], reason: "error", message: String(e && e.message || e) });
    }
  }
  if (p === "/api/refresh") {
    if (REFRESH_TOKEN && url.searchParams.get("token") !== REFRESH_TOKEN) return sendJson(res, 403, { ok: false, message: "缺少或错误的 token" });
    if (state.updating) return sendJson(res, 202, { ok: true, message: "更新进行中" });
    triggerUpdate("手动触发");
    return sendJson(res, 200, { ok: true, message: "已开始更新" });
  }

  // ---------- 站内对话 ----------
  if (p === "/api/chat/history") {
    const d = chatLogData();
    return sendJson(res, 200, { ok: true, messages: d.messages.slice(-40), llm: !!LLM_KEY, model: LLM_MODEL });
  }
  if (p === "/api/chat" && req.method === "POST") {
    if (!LLM_KEY) return sendJson(res, 503, { ok: false, message: "服务端未配置 LLM Key，暂时无法对话" });
    const ip = (req.headers["x-forwarded-for"] || req.socket.remoteAddress || "").toString();
    if (!chatRateOk(ip)) return sendJson(res, 429, { ok: false, message: "对话太频繁，请稍后再试（每小时 40 条上限）" });
    try {
      const body = await readBody(req);
      const text = String(body.message || "").trim().slice(0, 2000);
      if (!text) return sendJson(res, 400, { ok: false, message: "消息不能为空" });
      const d = chatLogData();
      const history = (Array.isArray(body.history) && body.history.length ? body.history : d.messages)
        .filter((m) => m && m.role && m.content)
        .slice(-10)
        .map((m) => ({ role: m.role === "assistant" ? "assistant" : "user", content: String(m.content).slice(0, 2000) }));
      const auto = autoRecord(text); // 先说“131期买了2注共4元”也会自动入账
      const reply = await callLLM([...history, { role: "user", content: text }], chatContext());
      if (!reply) return sendJson(res, 502, { ok: false, message: "模型返回为空，请重试" });
      const withNote = auto
        ? reply + "\n\n📌 已自动记入台账：第 " + auto.issue + " 期 · " + auto.mode + " · " + auto.bets + " 注 · 投入 " + auto.amount + " 元 · 中奖 " + auto.win + " 元（可在下方台账核对/修改）"
        : reply;
      d.messages.push({ role: "user", content: text, ts: new Date().toISOString() });
      d.messages.push({ role: "assistant", content: withNote, ts: new Date().toISOString() });
      saveChatLog(d);
      return sendJson(res, 200, { ok: true, reply: withNote, model: LLM_MODEL, recorded: auto || null });
    } catch (e) { return sendJson(res, 500, { ok: false, message: String(e && e.message || e) }); }
  }
  if (p === "/api/chat/clear" && req.method === "POST") {
    saveChatLog({ messages: [] });
    return sendJson(res, 200, { ok: true });
  }

  // ---------- 购彩台账 CSV 导出 ----------
  if (p === "/api/ledger/export.csv") {
    const d = ledgerData();
    const head = ["期号", "模式", "注数", "投入(元)", "中奖(元)", "盈亏(元)", "备注", "记录时间"];
    const escCell = (v, numeric) => {
      if (numeric) return String(Number(v) || 0);
      let s = String(v == null ? "" : v).replace(/[\r\n]+/g, " ").replace(/"/g, '""');
      if (/^[=+\-@]/.test(s)) s = "'" + s; // 防 CSV 公式注入(仅文本列)
      return '"' + s + '"';
    };
    const rows = d.entries.map((e) => [
      e.issue, e.mode, e.bets, e.amount, e.win,
      (Number(e.win) || 0) - (Number(e.amount) || 0),
      e.note || "", e.ts || "",
    ]);
    const NUM_COLS = { 2: true, 3: true, 4: true, 5: true };
    const headLine = head.map((v) => escCell(v, false)).join(",");
    const csv = "\uFEFF" + [headLine, ...rows.map((r) => r.map((v, i) => escCell(v, !!NUM_COLS[i])).join(","))].join("\r\n");
    res.writeHead(200, {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": 'attachment; filename="lottery-ledger.csv"',
      "Cache-Control": "no-store",
    });
    return res.end(csv);
  }

  // ---------- 购彩台账 ----------
  if (p === "/api/ledger") {
    if (req.method === "GET") {
      const d = ledgerData();
      const suggest = {};
      for (const e of d.entries.slice(-12)) { const s = suggestWin(e.issue); if (s) suggest[e.issue] = s; }
      return sendJson(res, 200, { ok: true, entries: d.entries, summary: ledgerSummary(), suggest });
    }
    if (req.method === "POST") {
      try {
        const b = await readBody(req);
        const d = ledgerData();
        if (b.action === "delete" && b.id) {
          d.entries = d.entries.filter((x) => x.id !== b.id);
        } else {
          const issue = String(b.issue || "").trim().slice(0, 7);
          if (!/^\d{7}$/.test(issue)) return sendJson(res, 400, { ok: false, message: "期号需为 7 位数字，如 2026131" });
          let date = String(b.date || "").slice(0, 10);
          if (!date) {
            try {
              const hist = readJson(path.join(DATA, "history.json"), null);
              const draw = (hist?.draws || []).find((x) => String(x.issue) === issue);
              if (draw && draw.date) date = String(draw.date).slice(0, 10);
            } catch {}
          }
          const entry = {
            id: b.id || ("L" + Date.now()),
            issue,
            date: date,
            mode: ["engine", "user-v1", "user-v2", "mixed", "other"].includes(b.mode) ? b.mode : "engine",
            bets: Math.max(0, Math.round(Number(b.bets) || 0)),
            amount: Math.max(0, Number(b.amount) || 0),
            win: Math.max(0, Number(b.win) || 0),
            note: String(b.note || "").slice(0, 200),
            ts: new Date().toISOString(),
          };
          d.entries = d.entries.filter((x) => x.id !== entry.id && !(x.issue === entry.issue && x.mode === entry.mode));
          d.entries.push(entry);
          d.entries.sort((x, y) => String(x.issue).localeCompare(String(y.issue)));
        }
        fs.mkdirSync(DATA, { recursive: true });
        fs.writeFileSync(LEDGER_FILE, JSON.stringify({ updatedAt: new Date().toISOString(), entries: d.entries }, null, 1), "utf8");
        return sendJson(res, 200, { ok: true, entries: d.entries, summary: ledgerSummary() });
      } catch (e) { return sendJson(res, 400, { ok: false, message: String(e && e.message || e) }); }
    }
  }

  if (p === "/") p = "/index.html";
  const file = path.join(ROOT, p);
  if (!file.startsWith(ROOT)) { res.writeHead(403); return res.end("forbidden"); }
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) {
      res.writeHead(404, { "Content-Type": "text/html; charset=utf-8" });
      return res.end("<meta charset='utf-8'><h1>404</h1><p>文件不存在: " + p + "</p>");
    }
    const ext = path.extname(file).toLowerCase();
    // HTML/JS/CSS/清单不缓存(每次校验), 避免更新后浏览器仍用旧样式; 图片等可缓存
    const noStore = p.startsWith("/data/") || [".html", ".js", ".css", ".webmanifest", ".json"].includes(ext);
    const cacheControl = noStore ? "no-cache, must-revalidate" : "public, max-age=3600";
    res.writeHead(200, {
      "Content-Type": MIME[ext] || "application/octet-stream",
      "Cache-Control": cacheControl,
      "Access-Control-Allow-Origin": "*",
    });
    fs.createReadStream(file).pipe(res);
  });
});

function tailLog(n) {
  try {
    const lines = fs.readFileSync(LOG, "utf8").trim().split("\n");
    return lines.slice(-n);
  } catch { return []; }
}

function runNode(script, timeoutMs = 300000) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(ROOT, script)], { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    let out = "", err = "";
    const timer = setTimeout(() => { try { child.kill(); } catch {} }, timeoutMs);
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("close", (code) => { clearTimeout(timer); resolve({ code, out, err }); });
    child.on("error", (e) => { clearTimeout(timer); resolve({ code: -1, out, err: String(e) }); });
  });
}

async function probeLatestIssue() {
  const url = "https://www.cwl.gov.cn/cwl_admin/front/cwlkj/search/kjxx/findDrawNotice?name=ssq&issueCount=1&issueStart=&issueEnd=&dayStart=&dayEnd=&pageNo=1&pageSize=1&week=&systemType=PC";
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), 20000);
  try {
    const res = await fetch(url, {
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36",
        Referer: "https://www.cwl.gov.cn/ygkj/wqkjgg/",
        Accept: "application/json, text/javascript, */*; q=0.01",
      }, signal: ctl.signal,
    });
    const j = await res.json();
    const it = j?.result?.[0];
    const sales = it.sales && it.sales !== "_" && it.sales !== "-" ? String(it.sales) : null;
    return it ? { issue: String(it.code), date: String(it.date).slice(0, 10), sales } : null;
  } catch { return null; } finally { clearTimeout(t); }
}

// —— 可选推送: 更新成功后把最新开奖与三模式下期号码 POST 到 webhook ——
function latestPeriod() {
  try {
    const dir = path.join(DATA, "periods");
    const files = fs.readdirSync(dir).filter((f) => /^\d{7}\.json$/.test(f)).sort();
    return files.length ? readJson(path.join(dir, files[files.length - 1]), null) : null;
  } catch { return null; }
}
function notifyText() {
  const meta = readJson(path.join(DATA, "meta.json"), null);
  const p = latestPeriod();
  const lines = [];
  if (meta && meta.latest) {
    const l = meta.latest;
    lines.push("第 " + l.issue + " 期开奖: " + l.red.map((x) => String(x).padStart(2, "0")).join(" ") + " + " + String(l.blue).padStart(2, "0"));
    if (l.sales) lines.push("销售额 " + (l.sales / 1e8).toFixed(2) + " 亿 · 奖池 " + (l.pool / 1e8).toFixed(2) + " 亿");
  }
  if (p && p.modes) {
    lines.push("下期 " + p.issue + " (" + (p.date || "") + ")");
    const names = { engine: "引擎", "user-v1": "规则v1", "user-v2": "规则v2" };
    for (const k of ["engine", "user-v1", "user-v2"]) {
      const m = p.modes[k];
      if (!m) continue;
      lines.push(names[k] + " 2元: " + m.single.text + " | 7+2: " + m.sevenTwo.red.join(" ") + " + " + m.sevenTwo.blue.join(" "));
    }
  }
  return lines.join("\n");
}
async function notify(title, text) {
  if (!NOTIFY) return;
  try {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), 10000);
    const res = await fetch(NOTIFY, {
      method: "POST",
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify({ title: title, text: text, content: text, body: text, message: text, desp: text }),
      signal: ctl.signal,
    });
    clearTimeout(t);
    log("推送完成 HTTP " + res.status);
  } catch (e) { log("推送失败(忽略): " + e.message); }
}

async function triggerUpdate(reason) {
  if (state.updating) return;
  state.updating = true;
  log("触发更新: " + reason);
  try {
    const r = await runNode("scripts/update.mjs");
    if (r.code !== 0) { state.errors++; log("更新脚本失败: " + (r.err || r.out).slice(-800)); }
    else {
      state.lastUpdate = new Date().toISOString();
      state.updateCount++;
      const txt = notifyText();
      if (txt && NOTIFY) await notify("双色球 " + (state.latestIssue || "更新") + " · 下期号码", txt);
    }
    const meta = readJson(path.join(DATA, "meta.json"), null);
    if (meta?.latest) { state.latestIssue = meta.latest.issue; state.latestDate = meta.latest.date; }
  } finally { state.updating = false; }
}

let timer = null;
async function tick() {
  const now = shanghaiNow();
  const inWindow = isDrawWindow(now);
  const interval = inWindow ? 60 * 1000 : 10 * 60 * 1000;
  state.nextProbeInSec = Math.round(interval / 1000);
  state.lastProbe = now.toISOString();

  if (!state.updating) {
    const probe = await probeLatestIssue();
    const meta = readJson(path.join(DATA, "meta.json"), null);
    if (probe && meta?.latest) {
      if (probe.issue !== meta.latest.issue) {
        log("探测到新开奖 " + probe.issue + " (" + probe.date + "), 开始更新");
        await triggerUpdate("新开奖 " + probe.issue);
      } else if (probe.sales && !meta.latest.sales) {
        // 官方先发号码、后补销售额/奖金明细: 同期号也要再抓一次补全
        log("最新期 " + probe.issue + " 官方明细已补全, 开始更新");
        await triggerUpdate("补全最新期 " + probe.issue + " 明细");
      }
    } else if (!meta) {
      await triggerUpdate("首次初始化");
    }
  }
  timer = setTimeout(tick, interval);
}

// 启动
fs.mkdirSync(DATA, { recursive: true });
const meta0 = readJson(path.join(DATA, "meta.json"), null);
if (meta0?.latest) { state.latestIssue = meta0.latest.issue; state.latestDate = meta0.latest.date; }
function lanUrls() {
  const out = [];
  try {
    const ifs = os.networkInterfaces();
    for (const name of Object.keys(ifs)) {
      for (const ni of ifs[name] || []) {
        if (ni.family === "IPv4" && !ni.internal && ni.address.startsWith("192.168.")) out.push("http://" + ni.address + ":" + PORT + "  (" + name + ")");
      }
    }
  } catch {}
  return out;
}
server.listen(PORT, HOST, () => {
  log("服务已启动: " + HOST + ":" + PORT + "  (数据 " + (meta0?.count ?? "?") + " 期, 最新 " + (state.latestIssue ?? "?") + ")");
  console.log("\n  双色球数据研究站已启动");
  console.log("  → 本机 http://127.0.0.1:" + PORT);
  for (const u of lanUrls()) console.log("  → 局域网 " + u);
  if (NOTIFY) console.log("  → 已启用更新推送 webhook");
  if (REFRESH_TOKEN) console.log("  → /api/refresh 需要 token");
  console.log("  自动跟踪: 周二/四/日 21:10-23:40 每分钟探测, 其余每 10 分钟\n");
  tick();
});
process.on("SIGINT", () => { log("服务关闭"); process.exit(0); });
