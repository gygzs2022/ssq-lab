#!/usr/bin/env node
/**
 * scripts/fetch_jilin.mjs —— 吉林省双色球专区数据维护 / 政策监控脚本
 *
 * 设计目标（与 CONTRACT.md 第 3 节配套）:
 *   1. 每次运行轮询一组官方/权威来源（吉林省民政厅、吉林省财政厅、中国福彩网公益金公告、
 *      中国福彩网政策法规、中国福彩网双色球开奖 API、吉林福彩网），抽取标题+日期+链接；
 *   2. 对每个条目计算内容哈希（sha1），与 data/jilin-state.json 中上次快照比对；
 *      新增条目写入 alerts，政策类条目自动补充进 policies；
 *   3. 重新统计 data/history.json 中吉林省一等奖（provinces 字段 "吉林N注"）写入 localWins；
 *   4. 生成 data/jilin.js（window.__JL__ = {...}）；写入前用 node:vm 实际执行校验，
 *      采用「临时文件 + 原子改名」避免写坏文件；全部来源失败时保留旧文件内容，
 *      仅更新 lastCheck / monitoring.status="degraded"。
 *
 * 依赖: 仅 Node 内置模块（要求 Node >= 18，使用原生 fetch）；无第三方依赖。
 * 用法:
 *   node scripts/fetch_jilin.mjs             # 抓取并更新 data/jilin.js
 *   node scripts/fetch_jilin.mjs --dry-run   # 只打印，不写任何文件
 *   node scripts/fetch_jilin.mjs --offline   # 跳过网络（用基线数据重建，用于自检）
 *   node scripts/fetch_jilin.mjs --quiet     # 只输出一行摘要
 */

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import vm from "node:vm";
import dns from "node:dns/promises";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const DATA_DIR = path.join(ROOT, "data");
const HISTORY_FILE = path.join(DATA_DIR, "history.json");
const OUT_FILE = path.join(DATA_DIR, "jilin.js");
const STATE_FILE = path.join(DATA_DIR, "jilin-state.json");

const ARGV = process.argv.slice(2);
const DRY_RUN = ARGV.includes("--dry-run");
const OFFLINE = ARGV.includes("--offline");
const QUIET = ARGV.includes("--quiet");
const FETCH_TIMEOUT_MS = 15000;
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";

const log = (...args) => { if (!QUIET) console.log(...args); };

/* ------------------------------------------------------------------ */
/* 0. 工具函数                                                         */
/* ------------------------------------------------------------------ */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const nowIso = () => new Date().toISOString();

function sha1(input) {
  return crypto.createHash("sha1").update(String(input), "utf8").digest("hex");
}

function stripTags(html) {
  return String(html)
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

function decodeHtml(buf, contentType) {
  const ct = String(contentType || "").toLowerCase();
  // 这些站点均为 UTF-8；GBK 页面极少，按 utf-8 兜底
  if (ct.includes("gbk") || ct.includes("gb2312")) {
    try { return new TextDecoder("gbk").decode(buf); } catch { /* fallthrough */ }
  }
  return new TextDecoder("utf-8").decode(buf);
}

function absolutize(base, href) {
  try { return new URL(href, base).href; } catch { return href; }
}

function isValidDate(s) {
  return typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s);
}

function dateFromUrl(href) {
  // ./202611/t20261109_9741040.html 或 /c/2026/11/10/672828.shtml
  const compact = /\bt(\d{4})(\d{2})(\d{2})_/.exec(href) || /\/t(\d{4})(\d{2})(\d{2})_/.exec(href);
  if (compact) return compact[1] + "-" + compact[2] + "-" + compact[3];
  const c = /\/c\/(\d{4})\/(\d{2})\/(\d{2})\//.exec(href);
  if (c) return c[1] + "-" + c[2] + "-" + c[3];
  return "";
}

function matchesKeywords(title, keywords) {
  if (!Array.isArray(keywords) || keywords.length === 0) return true;
  return keywords.some((k) => title.includes(k));
}

function isPolicyTitle(title) {
  // 过滤掉开奖公告/中奖明细等非政策条目，以及价值较低的第三方绩效评价公告
  if (/(开奖公告|开奖明细|中奖明细|第三方绩效评价|儿童福利和收养中心)/.test(title)) return false;
  return /(管理条例|实施细则|管理办法|办法|条例|规则|细则|派奖活动|使用情况的公告|筹集分配和使用情况|责任彩票报告|兑奖|通知)/.test(title);
}

function sortByDateDesc(items) {
  return items.slice().sort((a, b) => {
    if (a.date && b.date) return a.date < b.date ? 1 : a.date > b.date ? -1 : 0;
    if (a.date && !b.date) return -1;
    if (!a.date && b.date) return 1;
    return 0;
  });
}

function dedupeByUrl(items) {
  const seen = new Set();
  const out = [];
  for (const it of items) {
    if (!it || !it.url || seen.has(it.url)) continue;
    seen.add(it.url);
    out.push(it);
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* 1. 监控来源配置                                                     */
/* ------------------------------------------------------------------ */

const DEFAULT_SOURCES = [
  {
    id: "jl-mzt",
    name: "吉林省民政厅 · 通知公告",
    url: "https://mzt.jl.gov.cn/xxgk_2643/tzgg/",
    urls: [
      "https://mzt.jl.gov.cn/xxgk_2643/tzgg/",
      "https://mzt.jl.gov.cn/xxgk_2643/tzgg/index_1.html",
      "https://mzt.jl.gov.cn/xxgk_2643/tzgg/index_2.html",
    ],
    type: "官方公告",
    parser: "anchors",
    keywords: ["福彩", "彩票", "公益金"],
    note: "吉林省福利彩票发行中心主管单位（省民政厅）通知公告栏目，含福彩公益金使用情况公告；抓取前 3 页",
  },
  {
    id: "jl-czt",
    name: "吉林省财政厅 · 通知公告",
    url: "https://czt.jl.gov.cn/xwfb/tzgg/",
    urls: [
      "https://czt.jl.gov.cn/xwfb/tzgg/",
      "https://czt.jl.gov.cn/xwfb/tzgg/index_1.html",
      "https://czt.jl.gov.cn/xwfb/tzgg/index_2.html",
    ],
    type: "官方公告",
    parser: "anchors",
    keywords: ["彩票", "公益金"],
    note: "省级彩票公益金筹集分配使用情况的法定公告发布渠道；抓取前 3 页",
  },
  {
    id: "cwl-gyjmx",
    name: "中国福彩网 · 公益金使用公告",
    url: "https://www.cwl.gov.cn/fcgy/gyjxm/",
    type: "政策法规",
    parser: "cwl-list",
    keywords: ["公益金", "彩票", "福彩"],
    note: "中国福利彩票发行管理中心官网公益金公告栏目（含财政部/民政部/各省公告）",
  },
  {
    id: "cwl-czb",
    name: "中国福彩网 · 政策法规（财政部）",
    url: "https://www.cwl.gov.cn/zcfg/czb/",
    type: "政策法规",
    parser: "cwl-policy",
    keywords: ["彩票", "公益金", "管理"],
    note: "财政部彩票管理相关规章与规范性文件",
  },
  {
    id: "cwl-ssq-api",
    name: "中国福彩网 · 双色球开奖数据 API",
    url: "https://www.cwl.gov.cn/cwl_admin/front/cwlkj/search/kjxx/findDrawNotice?name=ssq&issueCount=5",
    type: "开奖数据",
    parser: "cwl-api",
    keywords: ["双色球"],
    note: "官方开奖结果 JSON 接口，用于识别吉林省一等奖中出动态",
  },
  {
    id: "jlfc",
    name: "吉林福彩网（官网）",
    url: "https://www.jlfc.com.cn/",
    type: "省级福彩官网",
    parser: "anchors",
    keywords: ["福彩", "双色球", "公益金", "派奖", "兑奖"],
    note: "吉林省福利彩票发行管理中心官方网站；当前环境 HTTPS 抓取失败时自动降级到省民政厅/省财政厅/中国福彩网",
  },
];

/* ------------------------------------------------------------------ */
/* 1.1 来源可配置：config/jilin-sources.json + JILIN_SOURCE_URLS 环境变量 */
/* ------------------------------------------------------------------ */

const CONFIG_DIR = path.join(ROOT, "config");
const SOURCES_CONFIG_FILE = path.join(CONFIG_DIR, "jilin-sources.json");
const CONFIGURED_PARSERS = new Set(["anchors", "cwl-list", "cwl-policy", "cwl-api"]);

function normalizeHttpUrl(raw) {
  try {
    const u = new URL(String(raw || "").trim());
    if (u.protocol !== "http:" && u.protocol !== "https:") return "";
    return u.toString();
  } catch {
    return "";
  }
}

function normalizeSource(input, fallback) {
  const base = fallback || {};
  const url = normalizeHttpUrl(input.url || base.url);
  if (!url) return null;
  const rawUrls = Array.isArray(input.urls) ? input.urls : Array.isArray(base.urls) ? base.urls : [];
  const urls = rawUrls.map(normalizeHttpUrl).filter(Boolean);
  const parser = CONFIGURED_PARSERS.has(input.parser)
    ? input.parser
    : CONFIGURED_PARSERS.has(base.parser)
      ? base.parser
      : "anchors";
  const keywords = Array.isArray(input.keywords) && input.keywords.length
    ? input.keywords.map(String)
    : Array.isArray(base.keywords)
      ? base.keywords
      : [];
  const rawName = input.name != null ? input.name : base.name;
  return {
    id: String(input.id != null ? input.id : base.id || "").trim() || "source-" + sha1(url).slice(0, 8),
    name: String(rawName || url).trim(),
    url,
    ...(urls.length ? { urls } : {}),
    type: String(input.type != null ? input.type : base.type || "自定义来源").trim(),
    parser,
    keywords,
    note: String(input.note != null ? input.note : base.note || "").trim(),
    enabled: input.enabled !== false,
  };
}

/** 读取来源配置：内置默认 → 配置文件覆盖/追加（按 id 合并）→ 环境变量替换省级官网入口 */
function loadSourceConfig() {
  let config = null;
  try {
    config = JSON.parse(fs.readFileSync(SOURCES_CONFIG_FILE, "utf8"));
  } catch (err) {
    if (err && err.code !== "ENOENT") log("[配置] config/jilin-sources.json 解析失败，改用内置默认来源：" + err.message);
  }
  const configured = config && Array.isArray(config.sources) ? config.sources : Array.isArray(config) ? config : [];
  const merged = DEFAULT_SOURCES.map((s) => normalizeSource({}, s)).filter(Boolean);
  const byId = new Map(merged.map((s) => [s.id, s]));

  for (const item of configured) {
    if (!item || typeof item !== "object") continue;
    const id = String(item.id != null ? item.id : "").trim();
    const existing = id ? byId.get(id) : null;
    const next = normalizeSource(item, existing || null);
    if (!next) {
      log("[配置] 跳过无效来源：" + (item.name || item.url || id || "?"));
      continue;
    }
    if (existing) {
      Object.assign(existing, next);
    } else {
      merged.push(next);
      byId.set(next.id, next);
    }
  }

  // 环境变量优先替换 / 新增省级官网来源（逗号、分号、空格分隔）
  const envUrls = String(process.env.JILIN_SOURCE_URLS || "")
    .split(/[\s,;]+/)
    .map(normalizeHttpUrl)
    .filter(Boolean);
  if (envUrls.length) {
    for (let i = merged.length - 1; i >= 0; i--) {
      if (merged[i].id === "jlfc" || merged[i].id.startsWith("env-source-")) merged.splice(i, 1);
    }
    envUrls.forEach((u, i) => {
      merged.push({
        id: "env-source-" + (i + 1),
        name: "自定义来源 " + (i + 1),
        url: u,
        type: "省级福彩官网",
        parser: "anchors",
        keywords: ["福彩", "双色球", "公益金", "派奖", "兑奖"],
        note: "由 JILIN_SOURCE_URLS 环境变量指定",
        enabled: true,
      });
    });
  }

  const active = merged.filter((s) => s.enabled !== false);
  if (!active.length) {
    log("[配置] 没有启用的来源，回退内置默认来源");
    return DEFAULT_SOURCES.map((s) => normalizeSource({}, s)).filter(Boolean);
  }
  return active;
}

/* 1.2 地区配置：config/regions.json（省级官方入口 + 监控地区 + 地区自适应） */
const REGIONS_CONFIG_FILE = path.join(CONFIG_DIR, "regions.json");
const NATIONAL_SOURCE_IDS = new Set(["cwl-gyjmx", "cwl-czb", "cwl-ssq-api"]);
const PROVINCE_SUFFIXES = ["壮族自治区", "回族自治区", "维吾尔自治区", "特别行政区", "自治区", "省", "市"];

function provinceName(raw) {
  let name = String(raw || "").trim();
  for (const suf of PROVINCE_SUFFIXES) {
    if (name.length > suf.length && name.endsWith(suf)) {
      name = name.slice(0, -suf.length);
      break;
    }
  }
  return name;
}

function loadRegionConfig() {
  let config = null;
  try {
    config = JSON.parse(fs.readFileSync(REGIONS_CONFIG_FILE, "utf8"));
  } catch (err) {
    if (err && err.code !== "ENOENT") log("[配置] config/regions.json 解析失败，使用内置地区配置：" + err.message);
  }
  const raw = config && Array.isArray(config.regions) ? config.regions : [];
  const regions = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const name = provinceName(item.name);
    if (!name) continue;
    const official = [];
    for (const o of Array.isArray(item.official) ? item.official : []) {
      const url = normalizeHttpUrl(typeof o === "string" ? o : o && o.url);
      if (!url) continue;
      let host = url;
      try { host = new URL(url).hostname; } catch {}
      official.push({ name: String((o && o.name) || host), url });
    }
    regions.push({ name, official, sources: Array.isArray(item.sources) ? item.sources : [] });
  }
  const fallback = { name: "吉林", official: [], sources: [] };
  const jl = regions.find((r) => r.name === "吉林") || regions[0] || fallback;
  const monitored = provinceName(process.env.REGION || (config && config.monitored) || jl.name) || jl.name;
  const def = provinceName((config && config.default) || jl.name) || jl.name;
  return {
    monitored,
    defaultRegion: def,
    autoDetect: !config || config.autoDetect !== false,
    geoApi: String((config && config.geoApi) || "http://ip-api.com/json/{ip}?lang=zh-CN&fields=status,country,regionName"),
    regions: regions.length ? regions : [fallback],
  };
}

const REGION_CONFIG = loadRegionConfig();
const MONITORED_REGION = REGION_CONFIG.regions.find((r) => r.name === REGION_CONFIG.monitored) || null;

/** 抓取源 = 国家级来源 + 监控地区的省级来源；吉林沿用 config/jilin-sources.json 的既有配置能力 */
function buildSources() {
  if (!MONITORED_REGION) {
    log("[地区] 监控地区 " + REGION_CONFIG.monitored + " 不在 config/regions.json 中，沿用内置来源");
    return loadSourceConfig();
  }
  if (REGION_CONFIG.monitored === "吉林") return loadSourceConfig();
  const out = DEFAULT_SOURCES.filter((s) => NATIONAL_SOURCE_IDS.has(s.id))
    .map((s) => normalizeSource({}, s))
    .filter(Boolean);
  const curated = MONITORED_REGION.sources
    .filter((s) => s && typeof s === "object")
    .map((s) => normalizeSource(s, { type: "省级官方", parser: "anchors", keywords: ["福彩", "双色球", "派奖", "公益金", "公告"] }))
    .filter(Boolean);
  if (curated.length) {
    out.push(...curated);
  } else {
    for (const o of MONITORED_REGION.official.slice(0, 3)) {
      const next = normalizeSource(
        {
          id: "region-" + sha1(REGION_CONFIG.monitored + "|" + o.url).slice(0, 8),
          name: o.name,
          url: o.url,
          type: "省级官方入口",
          parser: "anchors",
          keywords: ["福彩", "双色球", "派奖", "公益金", "公告", "通知"],
          note: "来自 config/regions.json",
        },
        { type: "省级官方入口" }
      );
      if (next) out.push(next);
    }
  }
  if (!out.some((s) => !NATIONAL_SOURCE_IDS.has(s.id))) {
    log("[地区] " + REGION_CONFIG.monitored + " 没有可抓取的省级来源，仅使用国家级来源");
  }
  return out;
}

const SOURCES = buildSources();

/* ------------------------------------------------------------------ */
/* 2. 抓取 + 解析                                                      */
/* ------------------------------------------------------------------ */

async function fetchText(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      redirect: "follow",
      headers: {
        "User-Agent": UA,
        Accept: "text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8",
        "Accept-Language": "zh-CN,zh;q=0.9",
        Referer: "https://www.cwl.gov.cn/",
      },
    });
    const buf = Buffer.from(await res.arrayBuffer());
    const text = decodeHtml(buf, res.headers.get("content-type"));
    return { ok: res.ok, status: res.status, text, bytes: buf.length };
  } finally {
    clearTimeout(timer);
  }
}

function parseAnchors(html, baseUrl) {
  const out = [];
  const re = /<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = re.exec(html)) !== null) {
    let title = stripTags(m[2]);
    if (!title || title.length < 6 || title.length > 160) continue;
    if (/^(更多|more|首页|上一页|下一页|尾页|登录|注册)/i.test(title)) continue;
    let date = "";
    const dm = /\[(\d{4}-\d{2}-\d{2})\]/.exec(title);
    if (dm) {
      date = dm[1];
      title = title.replace(/^\[[^\]]+\]\s*/, "");
    }
    if (!date) date = dateFromUrl(m[1]);
    if (!isValidDate(date)) date = "";
    out.push({ title, url: absolutize(baseUrl, m[1]), date });
  }
  return out;
}

function parseCwlList(html, baseUrl) {
  // <a href="/c/..."><div class="list"><span class="text1">title</span><span class="text2">date</span></div></a>
  const out = [];
  const re = /<a[^>]*href=["']([^"']+)["'][^>]*>\s*<div class="list">\s*<span class="text1">([\s\S]*?)<\/span>\s*<span class="text2">([\s\S]*?)<\/span>/gi;
  let m;
  while ((m = re.exec(html)) !== null) {
    const title = stripTags(m[2]);
    const date = stripTags(m[3]);
    if (!title || title.length < 4) continue;
    out.push({ title, url: absolutize(baseUrl, m[1]), date: isValidDate(date) ? date : dateFromUrl(m[1]) });
  }
  return out;
}

function parseCwlPolicy(html, baseUrl) {
  // <a href="/c/..."><li>...<div class="ul-text lg txt">title</div>...<div class="ul-date">date</div>
  const out = [];
  const re = /<a[^>]*href=["']([^"']+)["'][^>]*>[\s\S]{0,400}?<div class="ul-text lg txt">([\s\S]*?)<\/div>[\s\S]{0,400}?<div class="ul-date">([\s\S]*?)<\/div>/gi;
  let m;
  while ((m = re.exec(html)) !== null) {
    const title = stripTags(m[2]);
    const date = stripTags(m[3]);
    if (!title || title.length < 4) continue;
    out.push({ title, url: absolutize(baseUrl, m[1]), date: isValidDate(date) ? date : "" });
  }
  return out;
}

function parseCwlApi(text) {
  const json = JSON.parse(text);
  const list = Array.isArray(json.result) ? json.result : [];
  return list.map((r) => ({
    title: "双色球第" + r.code + "期开奖公告",
    url: r.detailsLink ? absolutize("https://www.cwl.gov.cn/", r.detailsLink) : "https://www.cwl.gov.cn/ygkj/wqkjgg/ssq/",
    date: String(r.date || "").slice(0, 10),
    extra: { issue: String(r.code), content: String(r.content || ""), special: String(r.specialRuleInfo || ""), addmoney2: String(r.addmoney2 || "") },
  }));
}

async function checkSource(source) {
  const result = {
    id: source.id,
    name: source.name,
    url: source.url,
    type: source.type,
    note: source.note || "",
    status: "failed",
    error: "",
    httpStatus: null,
    pagesOk: 0,
    pagesTotal: 0,
    items: [],
    checkedAt: nowIso(),
  };
  const pages = Array.isArray(source.urls) && source.urls.length ? source.urls : [source.url];
  result.pagesTotal = pages.length;
  const collected = [];
  const pageErrors = [];
  let rawLinks = 0;

  for (const pageUrl of pages) {
    try {
      const res = await fetchText(pageUrl);
      result.httpStatus = res.status;
      if (!res.ok) throw new Error("HTTP " + res.status);
      let parsed;
      if (source.parser === "cwl-list") parsed = parseCwlList(res.text, pageUrl);
      else if (source.parser === "cwl-policy") parsed = parseCwlPolicy(res.text, pageUrl);
      else if (source.parser === "cwl-api") parsed = parseCwlApi(res.text);
      else parsed = parseAnchors(res.text, pageUrl);

      rawLinks += parsed.length;
      collected.push(...parsed.filter((it) => matchesKeywords(it.title, source.keywords)));
      result.pagesOk += 1;
    } catch (err) {
      pageErrors.push(pageUrl + " -> " + (err && err.message ? err.message : String(err)).slice(0, 90));
    }
    await sleep(250);
  }

  try {
    if (result.pagesOk === 0) throw new Error(pageErrors.join("；") || "全部分页抓取失败");
    if (rawLinks < 2) throw new Error("页面可达但未解析到链接（可能改版）");
    result.items = dedupeByUrl(sortByDateDesc(collected)).slice(0, 40).map((it) => ({
      title: it.title,
      url: it.url,
      date: it.date || "",
      hash: sha1(source.id + "|" + it.title + "|" + it.url),
      extra: it.extra || undefined,
    }));
    result.status = "ok";
    if (pageErrors.length) result.note = result.note + "｜部分分页抓取失败：" + pageErrors.join("；");
    if (result.items.length === 0) result.note = result.note + "｜本次各页均未发现匹配关键词的条目（历史公告可在分页中检索）";
  } catch (err) {
    result.error = (err && err.message ? err.message : String(err)).slice(0, 220);
    // 失败时尝试 DNS 解析，便于报告区分「域名不存在」与「网络/HTTPS 不可达」
    try {
      const host = new URL(source.url).hostname;
      const addr = await dns.lookup(host);
      result.dns = addr && addr.address ? addr.address : "ok";
    } catch {
      result.dns = "failed";
    }
    result.note = result.note + "｜本次抓取失败：" + result.error + (result.dns === "failed" ? "（DNS 解析失败）" : "（DNS 可解析）");
  }
  return result;
}

/* ------------------------------------------------------------------ */
/* 3. 静态研究基线（已核实内容，失败/首次运行时作为兜底）               */
/* ------------------------------------------------------------------ */

const BASE_POLICIES = [
  {
    id: "p-2009-tiaoli",
    title: "《彩票管理条例》（国务院令第554号）",
    date: "2009-05-12",
    source: "中国政府网",
    url: "https://www.gov.cn/zhengce/content/2009-05/12/content_6358.htm",
    level: "国家",
    summary: "2009年4月22日国务院常务会议通过，2009年7月1日施行。第二十五条：中奖者应自开奖之日起60个自然日内兑奖，逾期视为弃奖；第十八条：禁止向未成年人销售彩票；第二十六条：不得向未成年人兑奖；第三十三条：彩票公益金专项用于社会福利、体育等社会公益事业，不用于平衡财政一般预算；第三十六条：公益金管理使用单位应每年向社会公告使用情况。",
    tags: ["法规", "兑奖", "公益金", "未成年人"],
  },
  {
    id: "p-2012-xize",
    title: "《彩票管理条例实施细则》（财政部、民政部、国家体育总局令第67号，2018年修订）",
    date: "2012-01-18",
    source: "中国政府网 / 中国福彩网",
    url: "https://www.cwl.gov.cn/c/2025-06-26/619387.shtml",
    level: "国家",
    summary: "2012年3月1日施行，2018年10月1日修订施行。第四十一条：中奖者自开奖之日起60个自然日内兑奖，最后一天为法定节假日或彩票市场休市的顺延至节后/休市结束后第一个工作日；第三十九条：开奖公告须包含兑奖期限；第四十八条：派奖活动资金可从游戏调节基金或一般调节基金支出，不得使用奖池资金、业务费。",
    tags: ["法规", "兑奖", "派奖"],
  },
  {
    id: "p-2021-gongyijin",
    title: "《彩票公益金管理办法》（财综〔2021〕18号）",
    date: "2021-05-20",
    source: "财政部 / 中国福彩网",
    url: "https://www.cwl.gov.cn/c/2021/06/17/491587.shtml",
    level: "国家",
    summary: "财政部2021年5月20日印发。明确公益金按国务院批准比例从彩票销售收入中提取，分别上缴中央财政和省级财政；逾期未兑奖奖金纳入公益金并全部留归地方使用；省级财政部门每年6月底前向社会公告上年度本行政区域公益金筹集、分配和使用情况（第二十六条）。",
    tags: ["公益金", "法规"],
  },
  {
    id: "p-2024-tax",
    title: "《关于彩票兑奖与适用税法有关口径的公告》（四部门2024年公告）",
    date: "2024-08-16",
    source: "中国政府网（新华社解读）",
    url: "https://www.gov.cn/zhengce/202408/content_6968804.htm",
    level: "国家",
    summary: "财政部、税务总局、民政部、体育总局2024年8月16日联合发布，自2024年9月1日起执行：一次中奖收入不超过1万元暂免征收个人所得税；超过1万元按“偶然所得”20%税率全额计税；电脑彩票以同一人在同一期同一游戏中获得的全部奖金为一次中奖收入；兑奖金额超过3000元须登记中奖人实名信息。",
    tags: ["个税", "兑奖", "法规"],
  },
  {
    id: "p-2026-paijiang",
    title: "中国福利彩票发行管理中心关于开展2026年双色球游戏派奖活动的公告",
    date: "2026-11-02",
    source: "中国福利彩票发行管理中心（广西福彩网转载）",
    url: "https://www.gxcaipiao.com.cn/14_111_7479.html",
    level: "国家",
    summary: "派奖自双色球第2026128期（2026年11月8日晚开奖）开始，资金约12亿元从游戏调节基金支出：二等奖特别奖总额3.6亿元，每期安排2000万元，单注派奖封顶500万元，预排18期；六等奖翻番奖总额8.4亿元，单票≥20元的六等奖每注加派5元；每期二等奖与特别奖合计执行单期7000万元封顶。",
    tags: ["派奖", "双色球"],
  },
  {
    id: "p-2024-paijiang",
    title: "2024年双色球12亿元派奖（11月3日起）",
    date: "2024-10-31",
    source: "广东福彩网（来源：中国福彩）",
    url: "https://www.gdfc.org.cn/article/270782.html",
    level: "国家",
    summary: "2024年双色球开展12亿元派奖，自2024年11月3日（第2024126期）起，设二等奖特别奖与六等奖翻番奖，参与条件为单票金额≥20元；历年派奖资金均来自双色球调节基金。",
    tags: ["派奖", "双色球"],
  },
  {
    id: "p-2022-jl-gongyijin",
    title: "《吉林省彩票公益金管理办法》（吉财综〔2022〕826号）",
    date: "2022-09-30",
    source: "吉林省财政厅",
    url: "https://czt.jl.gov.cn/zwgk/zzfg/202209/t20220930_1636770.html",
    level: "省级",
    summary: "吉林省财政厅2022年9月6日印发，依据《预算法》《彩票公益金管理办法》并结合吉林省实际制定，规范全省彩票公益金的筹集、分配、使用和监督管理（页面为印发通知，办法正文以附件doc形式发布，正文未获取到）。",
    tags: ["公益金", "省级"],
  },
  {
    id: "p-2025-jl-mzt",
    title: "吉林省民政厅关于2025年度福彩公益金使用情况的公告",
    date: "2026-06-23",
    source: "吉林省民政厅",
    url: "https://mzt.jl.gov.cn/xxgk_2643/tzgg/202606/t20260623_9651731.html",
    level: "省级",
    summary: "2025年度吉林省民政厅共分配福彩公益金13709万元（中央12209万元占89.06%、省级1500万元占10.94%）；老年人福利类8275万元（60.36%）、残疾人福利类2724万元（19.87%）、儿童福利类1615万元（11.78%）、社会公益类680万元（4.96%）、其他社会福利类415万元（3.03%）。",
    tags: ["公益金", "省级", "养老", "儿童", "残疾人"],
  },
  {
    id: "p-2024-jl-mzt",
    title: "吉林省民政厅关于2024年度福彩公益金使用情况的公告",
    date: "2025-06-26",
    source: "吉林省民政厅 / 中国福彩网",
    url: "https://www.cwl.gov.cn/c/2025/07/04/620526.shtml",
    level: "省级",
    summary: "2024年度吉林省民政厅共分配福彩公益金23411万元（中央14787万元占63.16%、省级8624万元占36.84%）；老年人福利类15448万元（65.99%）、残疾人福利类3238.4万元（13.83%）、儿童福利类3120.4万元（13.33%）、社会公益类776.2万元（3.32%）、其他社会福利类828万元（3.53%）。",
    tags: ["公益金", "省级", "养老", "儿童", "残疾人"],
  },
  {
    id: "p-2024-jl-czt",
    title: "关于吉林省2024年彩票公益金筹集分配和使用情况的公告（吉财公告〔2025〕42号）",
    date: "2025-06-06",
    source: "吉林省财政厅",
    url: "https://czt.jl.gov.cn/xwfb/tzgg/202506/t20250606_3462465.html",
    level: "省级",
    summary: "2024年全省销售彩票891139万元（福利彩票324819万元、体育彩票566320万元），提取彩票公益金225428万元（福彩公益金93920万元、体彩公益金131508万元），加逾期未兑奖2741万元，共筹集228169万元：上缴中央112714万元、地方留用115455万元（省级分成64411万元、市县分成51044万元）。公益金在中央与地方按5:5分配；吉林省留用部分福彩公益金省级与市县按5:5分配。",
    tags: ["公益金", "省级", "分配比例"],
  },
  {
    id: "p-2025-jl-czt",
    title: "关于吉林省2025年彩票公益金筹集分配和使用情况的公告（吉林省财政厅）",
    date: "2026-06-23",
    source: "吉林省财政厅",
    url: "https://czt.jl.gov.cn/xwfb/tzgg/202606/t20260623_3644455.html",
    level: "省级",
    summary: "2025年全省销售彩票896252万元（福利彩票331649万元、体育彩票564603万元），提取彩票公益金229578万元（福彩公益金97426万元、体彩公益金132152万元），加逾期未兑奖2847万元，共筹集232425万元：上缴中央114789万元、地方留用117636万元（省级分成65625万元、市县分成52011万元）。省级分成中预算安排支出53206万元：社会福利13232万元、体育20000万元、残疾人11282万元、文化8692万元，结转12419万元。",
    tags: ["公益金", "省级", "分配比例"],
  },
  {
    id: "p-2008-jl-duijiang",
    title: "《吉林省电脑福利彩票兑奖办法》（2008年3月1日修订施行）",
    date: "2008-04-08",
    source: "吉林省民政厅",
    url: "https://mzt.jl.gov.cn/mzyw_74261/zfdt/201607/t20160719_2608434.html",
    level: "省级",
    summary: "吉林省福彩中心修订后自2008年3月1日施行：双色球单张彩票中奖金额超过5000元（含5000元）到各市州福彩中心登记兑奖；5000元以下可在省内投注站兑取；一等奖中奖者到吉林省福彩中心兑奖（长春市西安大路1399号）。",
    tags: ["兑奖", "省级"],
  },
  {
    id: "p-2025-ssq-rule",
    title: "中国福彩网：数识双色球，记住4个数字（双色球基础规则）",
    date: "2025-03-14",
    source: "中国福彩网",
    url: "https://www.cwl.gov.cn/c/2025-03-14/608391.shtml",
    level: "国家",
    summary: "双色球2元/注；按当期销售额的51%、13%、36%分别计提彩票奖金、彩票发行费和彩票公益金（一张2元彩票贡献0.72元公益金）；每周二、四、日开奖；开奖日21:15通过中国福彩网等平台直播；共6个奖级。",
    tags: ["规则", "双色球", "开奖时间"],
  },
  {
    id: "p-2025-zeren",
    title: "中国福彩网：打造理性购彩氛围，做快乐的公益人",
    date: "2025-07-29",
    source: "中国福彩网",
    url: "https://www.cwl.gov.cn/c/2025/07/29/623799.shtml",
    level: "国家",
    summary: "全国福彩系统责任彩票措施：网点张贴“理性购彩 量力而行”“不得向未成年人销售彩票和兑奖”及风险控制提示；实施大额购彩预约制度（单日累计投注超1万元需提前预约、实名登记并签署《理性购彩承诺书》）；2024年9月起中福彩中心开通全国性心理咨询服务（每周二、周五下午）。",
    tags: ["责任彩票", "理性购彩", "未成年人"],
  },
  {
    id: "p-2026-jl-zeren",
    title: "吉林省福彩发布2025年度责任彩票报告",
    date: "2026-07-29",
    source: "吉林福彩（网易号“吉好看”转载）",
    url: "https://www.163.com/dy/article/L30BER0K05410626_pdya11y.html",
    level: "省级",
    summary: "2026年7月27日《吉林省福利彩票责任彩票报告（2025年）》发布，主题“公益初心贯长白，责任深耕益吉林”；2025年全省销售网点满意度99%、代销合同履约率100%；开展“福彩+文旅/商超”跨界融合、定点帮扶、公益展等活动；2025年度省民政厅分配福彩公益金13709万元。",
    tags: ["责任彩票", "省级"],
  },
  {
    id: "p-2019-jl-promo",
    title: "吉林福彩送好礼，双色球彩票送给你（780万元赠票活动）",
    date: "2019-06-26",
    source: "中国福彩网（来源：吉林福彩网）",
    url: "https://www.cwl.gov.cn/c/2019-06-26/454595.shtml",
    level: "省级",
    summary: "吉林省福彩中心2019年双色球促销：预算780万元，自2019076期（2019年7月2日开奖）起至2019114期或资金用完为止；吉林省内复式/胆拖投注单票≥14元赠1注、≥28元赠3注、≥168元赠10注。可作为吉林省级配套活动的历史案例。",
    tags: ["派奖", "省级", "促销"],
  },
];

const BASE_WELFARE = {
  fundSummary:
    "2025年度吉林省民政厅共分配福彩公益金13709万元（中央12209万元占89.06%、省级1500万元占10.94%），投向老年人福利8275万元（60.36%）、残疾人福利2724万元（19.87%）、儿童福利1615万元（11.78%）、社会公益680万元（4.96%）、其他社会福利415万元（3.03%）。2024年度共分配23411万元（中央14787万元、省级8624万元）。全省口径：2025年销售彩票896252万元（福利彩票331649万元、体育彩票564603万元），提取彩票公益金229578万元（福彩公益金97426万元），加逾期未兑奖2847万元，共筹集232425万元，上缴中央114789万元、地方留用117636万元（省级分成65625万元、市县分成52011万元）；2024年销售彩票891139万元（福利彩票324819万元），提取彩票公益金225428万元（福彩公益金93920万元），加逾期未兑奖2741万元，共筹集228169万元，上缴中央112714万元、地方留用115455万元（省级分成64411万元、市县分成51044万元）。公益金在中央与地方之间按5:5分配；吉林省留用福彩公益金省级与市县按5:5分配（体彩公益金省级与市县按6:4分配）。",
  fundraising: [
    {
      year: 2025,
      sales: 896252,
      welfareSales: 331649,
      sportsSales: 564603,
      fund: 229578,
      welfareFund: 97426,
      sportsFund: 132152,
      overdue: 2847,
      total: 232425,
      central: 114789,
      local: 117636,
      provinceShare: 65625,
      cityShare: 52011,
      note: "省级分成中预算安排支出53206万元（社会福利13232万元、体育20000万元、残疾人11282万元、文化8692万元），结转下年12419万元。",
      source: "https://czt.jl.gov.cn/xwfb/tzgg/202606/t20260623_3644455.html",
    },
    {
      year: 2024,
      sales: 891139,
      welfareSales: 324819,
      sportsSales: 566320,
      fund: 225428,
      welfareFund: 93920,
      sportsFund: 131508,
      overdue: 2741,
      total: 228169,
      central: 112714,
      local: 115455,
      provinceShare: 64411,
      cityShare: 51044,
      note: "省级分成中预算安排支出62442万元（社会福利16761万元、体育26472万元、残疾人2960万元、教育249万元、其他16000万元），结转下年1969万元。",
      source: "https://czt.jl.gov.cn/xwfb/tzgg/202506/t20250606_3462465.html",
    },
  ],
  allocations: [
    {
      year: 2025,
      total: 13709,
      detail: [
        { item: "中央福彩公益金", amount: 12209, note: "占比89.06%；社会福利事业项目9664万元、居家和社区基本养老服务提升行动2575万元、试点项目-30万元" },
        { item: "省级福彩公益金", amount: 1500, note: "占比10.94%；部门预算560万元、转移支付940万元" },
        { item: "老年人福利类项目", amount: 8275, note: "占比60.36%；公办养老机构维修改造1668万元、综合嵌入式社区居家养老服务中心1552万元、社区老年食堂1345万元、农村养老大院助餐1335万元、居家和社区基本养老服务2575万元、县域养老试点-200万元" },
        { item: "残疾人福利类项目", amount: 2724, note: "占比19.87%；康复辅助器具机构设施设备1694万元、精康融合行动340万元、精神障碍社区康复试点330万元、爱心助行200万元、足脊筛查100万元等" },
        { item: "儿童福利类项目", amount: 1615, note: "占比11.78%；福彩圆梦·孤儿助学733万元、儿童福利机构设施520万元、孤儿医疗康复明天计划132万元、未成年人保护中心139万元等" },
        { item: "社会公益类项目", amount: 680, note: "占比4.96%；殡葬服务机构设施设备590万元、节地生态安葬40万元、公益性公墓试点50万元" },
        { item: "其他社会福利项目", amount: 415, note: "占比3.03%；援疆援藏95万元、流浪乞讨人员救助机构160万元、婚俗改革160万元" },
      ],
    },
    {
      year: 2024,
      total: 23411,
      detail: [
        { item: "中央福彩公益金", amount: 14787, note: "占比63.16%；社会福利事业4488+6589万元、试点1200万元、居家和社区基本养老服务2510万元" },
        { item: "省级福彩公益金", amount: 8624, note: "占比36.84%；部门预算2068万元、转移支付6556万元" },
        { item: "老年人福利类项目", amount: 15448, note: "占比65.99%；含中央9435万元、省级6013万元（适老化改造1600万元、社区居家养老改革试点800万元等）" },
        { item: "残疾人福利类项目", amount: 3238.4, note: "占比13.83%；精康融合行动911万元、假肢康复中心设备配置700万元、爱心助行200万元等" },
        { item: "儿童福利类项目", amount: 3120.4, note: "占比13.33%；福彩圆梦·孤儿助学793+350万元、孤儿医疗康复明天计划349+61万元等" },
        { item: "社会公益类项目", amount: 776.2, note: "占比3.32%；殡仪馆殡葬设施604.4万元、公益性安葬设施107.8万元等" },
        { item: "其他社会福利项目", amount: 828, note: "占比3.53%；婚俗改革235万元、援疆援藏200万元、慈善基金200万元等" },
      ],
    },
  ],
  projects: [
    { name: "福彩圆梦·孤儿助学工程", year: 2025, money: 733, desc: "省级+中央福彩公益金资助孤儿接受中高等教育；2024年度为中央793万元、省级350万元。" },
    { name: "居家和社区基本养老服务提升行动", year: 2025, money: 2575, desc: "中央福彩公益金支持，2024年度为2510万元。" },
    { name: "精康融合行动", year: 2025, money: 340, desc: "省级福彩公益金支持精神障碍社区康复服务；2024年度中央资金911万元。" },
    { name: "爱心助行", year: 2025, money: 200, desc: "省假肢康复中心为困难残疾人适配假肢等康复辅具。" },
    { name: "公办养老机构维修改造和设施设备配置", year: 2025, money: 1668, desc: "老年人福利类，重点支持公办养老机构消防与设施改造。" },
    { name: "社区老年食堂", year: 2025, money: 1345, desc: "老年人福利类，支持社区老年助餐服务。" },
    { name: "特殊困难老年人家庭适老化改造", year: 2024, money: 1600, desc: "2024年度省级福彩公益金项目。" },
    { name: "孤儿医疗康复明天计划", year: 2025, money: 132, desc: "儿童福利类，资助孤儿医疗康复；2024年度为中央349万元+省级61万元。" },
    { name: "未成年人保护中心维修改造和设施设备配置", year: 2025, money: 139, desc: "儿童福利类项目。" },
    { name: "殡葬服务机构设施设备配置", year: 2025, money: 590, desc: "社会公益类项目。" },
  ],
};

const BASE_RULES = {
  drawTime: "每周二、四、日 21:15 开奖（中国福彩网等平台直播）",
  claim: "自开奖之日起60个自然日内兑奖；最后一天为法定节假日或彩票市场休市的，顺延至节后/休市结束后第一个工作日",
  topPrize: "一等奖中奖者到吉林省福利彩票发行管理中心兑奖（长春市西安大路1399号）；单注奖金以当期官方开奖公告为准",
  tax: "一次中奖收入≤1万元暂免个人所得税；超过1万元按偶然所得20%全额计税（2024-09-01起执行）；兑奖超3000元登记实名信息",
  minor: "禁止向未成年人销售彩票和兑付奖金",
  price: "2元/注",
  fundSplit: "销售额51%计提奖金、13%计提发行费、36%计提公益金",
  jilinClaim: "单张中奖≤5000元可在省内投注站兑付；>5000元到各市州福彩中心；一等奖到省福彩中心（依据《吉林省电脑福利彩票兑奖办法》）",
  channels: [
    { name: "中国福彩网", url: "https://www.cwl.gov.cn/", note: "中国福利彩票发行管理中心官网：开奖公告、公益金、政策法规、责任彩票" },
    { name: "吉林省民政厅", url: "https://mzt.jl.gov.cn/", note: "吉林省福彩中心主管单位；发布福彩公益金使用情况公告" },
    { name: "吉林省财政厅", url: "https://czt.jl.gov.cn/", note: "发布吉林省彩票公益金筹集分配使用情况公告" },
    { name: "吉林福彩网", url: "https://www.jlfc.com.cn/", note: "吉林福彩官网；2026-11-11 本环境 HTTPS 抓取失败，官网正文未获取到" },
    { name: "福彩客服热线", url: "https://www.cwl.gov.cn/", note: "954168（中国福利彩票客服）" },
  ],
};

function buildRegionRules(region, isMonitoredJilin) {
  const rules = JSON.parse(JSON.stringify(BASE_RULES));
  if (isMonitoredJilin) return rules;
  delete rules.jilinClaim;
  rules.topPrize = "一等奖中奖者到省级福利彩票发行中心兑奖，具体地址与流程以当地福彩中心公告为准";
  const official = region && Array.isArray(region.official) ? region.official : [];
  rules.channels = official
    .map((o) => ({ name: o.name, url: o.url, note: "该地区官方渠道（来自 config/regions.json）" }))
    .concat([{ name: "中国福彩网", url: "https://www.cwl.gov.cn/", note: "全国开奖公告、公益金、政策法规" }]);
  return rules;
}

const BASE_ALERTS = [
  {
    date: "2026-11-11",
    level: "warn",
    title: "吉林福彩官网抓取异常",
    content: "https://www.jlfc.com.cn 在本环境 HTTPS 抓取失败（DNS 可解析），已自动改用吉林省民政厅、吉林省财政厅、中国福彩网作为备选信息源；官网正文内容未获取到。",
  },
  {
    date: "2026-11-10",
    level: "data",
    title: "本地数据统计：吉林一等奖累计292注",
    content: "data/history.json 中 2013-01-01 至 2026-11-10 共 2087 期含省份字段，吉林一等奖 292 注/216 期，占全国一等奖 21086 注的 1.385%。",
  },
  {
    date: "2026-11-02",
    level: "info",
    title: "2026年双色球12亿元派奖启动",
    content: "中福彩中心公告：自第2026128期（11月8日开奖）起，二等奖特别奖每期2000万元（单注封顶500万元）、六等奖翻番奖5元→10元，单票≥20元参与，资金约12亿元来自双色球调节基金。",
  },
  {
    date: "2026-06-23",
    level: "info",
    title: "吉林省2025年度福彩公益金使用情况公告发布",
    content: "省民政厅分配福彩公益金13709万元：老年人福利8275万元（60.36%）、残疾人福利2724万元（19.87%）、儿童福利1615万元（11.78%）。",
  },
];

/* ------------------------------------------------------------------ */
/* 4. 本地一等奖统计                                                   */
/* ------------------------------------------------------------------ */

/** 全国各省一等奖分布：从 history.json 的 provinces 字段解析，供地区自适应展示 */
function buildByProvince(covered, nationalFirstPrizes, latestDate) {
  const map = new Map();
  for (const d of covered) {
    const text = String(d.provinces || "");
    if (!text) continue;
    const lvl1 = (d.prizes || []).find((p) => p && p.lvl === 1);
    const amount = lvl1 && typeof lvl1.money === "number" ? lvl1.money : null;
    const re = /([\u4e00-\u9fa5]{2,6}?)(\d+)注/g;
    let m;
    while ((m = re.exec(text))) {
      const name = provinceName(m[1]);
      const n = Number(m[2]);
      if (!name || !Number.isFinite(n) || n <= 0) continue;
      const cur = map.get(name) || { name, totalCount: 0, issuesWithWin: 0, wins: [] };
      cur.totalCount += n;
      cur.issuesWithWin += 1;
      cur.wins.push({ issue: String(d.issue), date: String(d.date), n, amount });
      map.set(name, cur);
    }
  }
  const cutoff = latestDate ? new Date(latestDate + "T00:00:00Z").getTime() - 30 * 86400000 : 0;
  const out = {};
  for (const [name, v] of map) {
    v.wins.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : Number(a.issue) - Number(b.issue)));
    let count30d = 0;
    if (cutoff) {
      for (const w of v.wins) {
        if (new Date(w.date + "T00:00:00Z").getTime() >= cutoff) count30d += w.n;
      }
    }
    out[name] = {
      name,
      totalCount: v.totalCount,
      issuesWithWin: v.issuesWithWin,
      count30d,
      sharePct: nationalFirstPrizes > 0 ? Number(((v.totalCount / nationalFirstPrizes) * 100).toFixed(3)) : 0,
      recent: v.wins.slice(-8).reverse(),
    };
  }
  return out;
}

function computeLocalWins() {
  const raw = fs.readFileSync(HISTORY_FILE, "utf8");
  const data = JSON.parse(raw);
  const draws = Array.isArray(data.draws) ? data.draws : [];
  if (draws.length === 0) throw new Error("history.json draws 为空");

  const covered = draws.filter((d) => String(d.provinces || "").trim() !== "");
  let totalCount = 0;
  let totalFirstPrizes = 0;
  let issuesWithWin = 0;
  const byYearMap = new Map();
  const wins = [];

  for (const d of covered) {
    const lvl1 = (d.prizes || []).find((p) => p && p.lvl === 1);
    totalFirstPrizes += lvl1 && typeof lvl1.wins === "number" ? lvl1.wins : 0;
    const m = new RegExp(REGION_CONFIG.monitored + "(\\d+)注").exec(String(d.provinces || ""));
    if (!m) continue;
    const n = Number(m[1]);
    if (!Number.isFinite(n) || n <= 0) continue;
    totalCount += n;
    issuesWithWin += 1;
    const year = String(d.date || "").slice(0, 4);
    const y = byYearMap.get(year) || { year, count: 0, issues: 0 };
    y.count += n;
    y.issues += 1;
    byYearMap.set(year, y);
    wins.push({ issue: String(d.issue), date: String(d.date), n, amount: lvl1 && typeof lvl1.money === "number" ? lvl1.money : null });
  }

  wins.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : Number(a.issue) - Number(b.issue)));
  const latestDate = String(draws[draws.length - 1].date || "");
  let count30d = 0;
  if (latestDate) {
    const cutoff = new Date(latestDate + "T00:00:00Z").getTime() - 30 * 86400000;
    for (const w of wins) {
      if (new Date(w.date + "T00:00:00Z").getTime() >= cutoff) count30d += w.n;
    }
  }
  const sharePct = totalFirstPrizes > 0 ? Number(((totalCount / totalFirstPrizes) * 100).toFixed(3)) : 0;

  return {
    count30d,
    totalCount,
    issuesWithWin,
    jilinSharePct: sharePct,
    byProvince: buildByProvince(covered, totalFirstPrizes, latestDate),
    nationalFirstPrizes: totalFirstPrizes,
    byYear: [...byYearMap.values()].sort((a, b) => (a.year < b.year ? -1 : 1)),
    recent: wins.slice(-12).reverse(),
    coverage: {
      from: covered.length ? String(covered[0].date) : "",
      to: latestDate,
      issues: covered.length,
      note: "省份字段自 2013-01-01 起可用；2011-2012 期次无省份明细，不计入占比。recent.amount 为单注一等奖奖金（元）。",
    },
  };
}

/* ------------------------------------------------------------------ */
/* 5. 状态读写 + 输出校验                                              */
/* ------------------------------------------------------------------ */

function loadState() {
  if (!fs.existsSync(STATE_FILE)) return null;
  try {
    const st = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
    if (!st || typeof st !== "object") return null;
    if (!st.sources || typeof st.sources !== "object") st.sources = {};
    if (!Array.isArray(st.alerts)) st.alerts = [];
    if (!Array.isArray(st.autoPolicies)) st.autoPolicies = [];
    if (!Array.isArray(st.winIssues)) st.winIssues = [];
    return st;
  } catch (err) {
    log("[warn] data/jilin-state.json 解析失败，将按首次运行处理：" + err.message);
    return null;
  }
}

function readExistingData() {
  if (!fs.existsSync(OUT_FILE)) return null;
  try {
    const js = fs.readFileSync(OUT_FILE, "utf8");
    const sandbox = { window: {} };
    vm.createContext(sandbox);
    vm.runInContext(js, sandbox, { timeout: 3000 });
    return sandbox.window.__JL__ || null;
  } catch (err) {
    log("[warn] 现有 data/jilin.js 无法解析，将使用内置基线：" + err.message);
    return null;
  }
}

function validateData(data) {
  if (!data || typeof data !== "object") throw new Error("__JL__ 为空");
  if (!data.region || typeof data.region !== "string") throw new Error("region 字段异常");
  if (!data.monitoring || !Array.isArray(data.monitoring.sources)) throw new Error("monitoring.sources 缺失");
  if (!Array.isArray(data.policies) || data.policies.length === 0) throw new Error("policies 为空");
  if (!data.welfare || !Array.isArray(data.welfare.allocations)) throw new Error("welfare.allocations 缺失");
  const lw = data.localWins;
  if (!lw || typeof lw.totalCount !== "number" || !Array.isArray(lw.recent)) throw new Error("localWins 结构异常");
  if (!data.rules || !data.rules.drawTime || !data.rules.claim) throw new Error("rules 缺失");
  if (!Array.isArray(data.alerts)) throw new Error("alerts 缺失");
  return true;
}

function renderJs(data) {
  return (
    "/* 本文件由 scripts/fetch_jilin.mjs 自动生成/维护，请勿手工编辑；" +
    "数据来源与核实说明见 reports/jilin-policy.md */\n" +
    "window.__JL__ = " +
    JSON.stringify(data, null, 2) +
    ";\n"
  );
}

function validateAndWrite(data) {
  validateData(data);
  const js = renderJs(data);

  // 先写临时文件并做一次真实执行校验，通过后再原子替换，避免写坏正式文件
  const tmp = OUT_FILE + ".tmp-" + process.pid;
  fs.writeFileSync(tmp, js, "utf8");
  try {
    const sandbox = { window: {} };
    vm.createContext(sandbox);
    vm.runInContext(fs.readFileSync(tmp, "utf8"), sandbox, { timeout: 3000 });
    validateData(sandbox.window.__JL__);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw new Error("生成内容校验失败，未写入 data/jilin.js：" + err.message);
  }

  if (DRY_RUN) {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    log("[dry-run] 校验通过，未写入文件（JS 长度 " + js.length + " 字符）");
    return { written: false, bytes: js.length };
  }

  const backup = OUT_FILE + ".bak";
  if (fs.existsSync(OUT_FILE)) {
    try { fs.copyFileSync(OUT_FILE, backup); } catch { /* ignore */ }
  }
  try {
    fs.renameSync(tmp, OUT_FILE);
  } catch (err) {
    // Windows 下极少数情况 rename 覆盖失败，退化为直接写（已有 .bak 可恢复）
    try { fs.writeFileSync(OUT_FILE, js, "utf8"); } catch (e2) {
      throw new Error("写入 data/jilin.js 失败：" + e2.message);
    }
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
  }
  // 写完回读校验；失败则用备份恢复
  try {
    const sandbox = { window: {} };
    vm.createContext(sandbox);
    vm.runInContext(fs.readFileSync(OUT_FILE, "utf8"), sandbox, { timeout: 3000 });
    validateData(sandbox.window.__JL__);
  } catch (err) {
    if (fs.existsSync(backup)) {
      try { fs.copyFileSync(backup, OUT_FILE); } catch { /* ignore */ }
    }
    throw new Error("写入后回读校验失败，已尝试恢复备份：" + err.message);
  }
  // 回读校验通过，删除临时备份，保持数据目录整洁
  if (fs.existsSync(backup)) {
    try { fs.unlinkSync(backup); } catch { /* ignore */ }
  }
  return { written: true, bytes: js.length };
}

function saveState(state) {
  if (DRY_RUN) return;
  const tmp = STATE_FILE + ".tmp-" + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2), "utf8");
  try {
    fs.renameSync(tmp, STATE_FILE);
  } catch {
    fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2), "utf8");
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
  }
}

/* ------------------------------------------------------------------ */
/* 6. 主流程                                                           */
/* ------------------------------------------------------------------ */

function alertKey(a) {
  return sha1(String(a.date) + "|" + String(a.title));
}

function pushAlert(alerts, alert) {
  const key = alertKey(alert);
  if (alerts.some((a) => alertKey(a) === key)) return false;
  alerts.push(alert);
  return true;
}

function finalizeAlerts(alerts) {
  const seen = new Set();
  const out = [];
  for (const a of alerts) {
    if (!a || !a.title) continue;
    const k = alertKey(a);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push({
      date: isValidDate(a.date) ? a.date : new Date().toISOString().slice(0, 10),
      level: a.level || "info",
      title: String(a.title).slice(0, 120),
      content: String(a.content || "").slice(0, 600),
    });
  }
  out.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
  return out.slice(0, 80);
}

async function main() {
  const startedAt = nowIso();
  const today = startedAt.slice(0, 10);
  let state = loadState();
  const existing = readExistingData();
  const firstRun = !state;
  // 内置政策已覆盖的文档不重复采集/告警
  const basePolicyUrls = new Set(BASE_POLICIES.map((p) => p.url));

  if (!state) {
    state = {
      version: 1,
      createdAt: startedAt,
      lastCheck: null,
      lastSsqIssue: null,
      winIssues: [],
      sources: {},
      autoPolicies: [],
      alerts: existing && Array.isArray(existing.alerts) ? existing.alerts.slice() : BASE_ALERTS.slice(),
    };
    // 兼容「有 jilin.js 无 state」：保留旧文件中的自动策略
    if (existing && Array.isArray(existing.policies)) {
      const baseIds = new Set(BASE_POLICIES.map((p) => p.id));
      state.autoPolicies = existing.policies.filter((p) => p && p.id && !baseIds.has(p.id));
    }
  }

  // 6.1 抓取所有来源
  let results;
  if (OFFLINE) {
    results = SOURCES.map((s) => ({ id: s.id, name: s.name, url: s.url, type: s.type, note: s.note || "", status: "failed", error: "offline 模式跳过网络", httpStatus: null, items: [], checkedAt: nowIso() }));
    log("[offline] 已跳过网络抓取，仅用基线数据重建 data/jilin.js");
  } else {
    log("开始轮询 " + SOURCES.length + " 个来源 ...");
    results = [];
    for (const s of SOURCES) {
      const r = await checkSource(s);
      results.push(r);
      log("  [" + (r.status === "ok" ? "OK  " : "FAIL") + "] " + r.name + " -> 条目 " + r.items.length + (r.error ? " (" + r.error + ")" : ""));
      await sleep(400); // 温和轮询，避免对官方站点造成压力
    }
  }

  const okCount = results.filter((r) => r.status === "ok").length;
  const total = results.length;
  const allFailed = okCount === 0;
  let overall = allFailed ? "degraded" : okCount < total ? "partial" : "ok";

  // 6.2 与上次快照比对，找新增
  const newItems = [];
  const updatedSourcesState = {};
  for (const r of results) {
    const prev = (state.sources && state.sources[r.id]) || null;
    const prevHashes = new Set(prev && Array.isArray(prev.items) ? prev.items.map((i) => i.hash) : []);
    const items = r.items.map((it) => ({ hash: it.hash, title: it.title, url: it.url, date: it.date }));
    if (r.status === "ok") {
      for (const it of items) {
        if (!prevHashes.has(it.hash)) newItems.push({ ...it, sourceId: r.id, sourceName: r.name });
      }
      updatedSourcesState[r.id] = {
        name: r.name,
        url: r.url,
        status: "ok",
        lastCheck: r.checkedAt,
        httpStatus: r.httpStatus,
        error: "",
        items,
      };
    } else {
      // 失败来源保留上次条目，避免下次误判为「新增」
      updatedSourcesState[r.id] = {
        name: r.name,
        url: r.url,
        status: r.error && r.error.includes("offline") ? "skipped" : "failed",
        lastCheck: r.checkedAt,
        httpStatus: r.httpStatus,
        error: r.error,
        dns: r.dns || "",
        items: prev && Array.isArray(prev.items) ? prev.items : [],
      };
    }
  }

  // 首次运行不产生「新增」告警（只建立基线），但把政策类条目补充进 policies
  const effectiveNew = firstRun ? [] : newItems;

  // 6.3 政策条目合并（内置基线 + 上次自动采集 + 本次新条目）
  const autoPolicies = Array.isArray(state.autoPolicies) ? state.autoPolicies.slice() : [];
  const policyHashes = new Set(autoPolicies.map((p) => p.id));
  // 首次运行：每个来源取最新的若干条相关条目，作为自动政策的初始样本；之后只看本次新增
  const candidates = firstRun
    ? results
        .filter((r) => r.status === "ok")
        .flatMap((r) => sortByDateDesc(r.items.map((it) => ({ ...it, sourceId: r.id, sourceName: r.name }))).slice(0, 6))
        .slice(0, 40)
    : effectiveNew;

  let addedPolicies = 0;
  for (const it of candidates) {
    if (addedPolicies >= 20) break;
    if (it.sourceId === "cwl-ssq-api") continue; // 开奖数据由本地统计处理，不进政策库
    if (basePolicyUrls.has(it.url)) continue; // 内置政策已收录同一文档
    if (!isPolicyTitle(it.title)) continue;
    const id = "auto-" + sha1(it.sourceId + "|" + it.title + "|" + it.url).slice(0, 12);
    if (policyHashes.has(id)) continue;
    policyHashes.add(id);
    autoPolicies.push({
      id,
      title: it.title,
      date: isValidDate(it.date) ? it.date : today,
      source: it.sourceName,
      url: it.url,
      level: String(it.sourceId).startsWith("jl") ? "省级" : "国家",
      summary: "由 fetch_jilin.mjs 自动采集自「" + it.sourceName + "」，标题：" + it.title + "；自动摘要未经人工逐条核对，引用前请打开原文确认。",
      tags: ["自动采集"],
    });
    addedPolicies += 1;
  }

  // 6.4 告警
  const alerts = Array.isArray(state.alerts) ? state.alerts.slice() : [];
  let addedAlerts = 0;

  if (firstRun) {
    addedAlerts += pushAlert(alerts, {
      date: today,
      level: "info",
      title: "吉林专区监控初始化",
      content:
        "已建立 " + total + " 个信息源基线（本次成功 " + okCount + " 个），发现相关条目 " +
        results.reduce((n, r) => n + r.items.length, 0) + " 条；后续每日轮询将把新增条目写入 alerts。",
    })
      ? 1
      : 0;
  } else {
    const MAX_ALERTS_PER_RUN = 8;
    for (const it of effectiveNew.slice(0, MAX_ALERTS_PER_RUN)) {
      if (basePolicyUrls.has(it.url)) continue; // 内置政策已覆盖的文档不重复告警
      if (pushAlert(alerts, {
        date: isValidDate(it.date) ? it.date : today,
        level: "info",
        title: "监测到新条目：" + it.title,
        content: "来源：" + it.sourceName + "；链接：" + it.url,
      })) addedAlerts += 1;
    }
    if (effectiveNew.length > MAX_ALERTS_PER_RUN) {
      pushAlert(alerts, {
        date: today,
        level: "info",
        title: "本次另有 " + (effectiveNew.length - MAX_ALERTS_PER_RUN) + " 条新增信息未逐条告警",
        content: "完整条目已写入 data/jilin-state.json，可在 policies 或对应来源中查看。",
      });
    }
  }

  // 6.5 双色球开奖 API：识别吉林省一等奖中出动态
  const apiResult = results.find((r) => r.id === "cwl-ssq-api");
  if (apiResult && apiResult.status === "ok") {
    const issues = apiResult.items
      .map((it) => ({ issue: String(it.extra && it.extra.issue), content: String(it.extra && it.extra.content), date: it.date, url: it.url }))
      .filter((it) => /^\d{7}$/.test(it.issue))
      .sort((a, b) => (a.issue < b.issue ? 1 : -1));
    const maxIssue = issues.length ? issues[0].issue : null;
    const prevMax = state.lastSsqIssue || null;
    const winIssues = new Set(Array.isArray(state.winIssues) ? state.winIssues : []);
    for (const it of issues) {
      const m = new RegExp(REGION_CONFIG.monitored + "(\\d+)注").exec(it.content);
      if (!m) continue;
      winIssues.add(it.issue);
      const isNewIssue = prevMax ? it.issue > prevMax : false;
      if (!firstRun && isNewIssue) {
        pushAlert(alerts, {
          date: isValidDate(it.date) ? it.date : today,
          level: "success",
          title: "双色球" + it.issue + "期 " + REGION_CONFIG.monitored + "中出" + m[1] + "注一等奖",
          content: "开奖日期 " + it.date + "；" + REGION_CONFIG.monitored + "一等奖 " + m[1] + " 注。来源：中国福彩网开奖公告 " + it.url,
        });
      }
    }
    if (maxIssue && (!prevMax || maxIssue > prevMax)) state.lastSsqIssue = maxIssue;
    state.winIssues = [...winIssues].sort();
  } else if (!state.lastSsqIssue) {
    state.lastSsqIssue = null;
  }

  // 6.6 本地一等奖统计
  let localWins;
  let historyError = "";
  try {
    localWins = computeLocalWins();
  } catch (err) {
    historyError = err.message;
    localWins = (existing && existing.localWins) || {
      count30d: 0,
      totalCount: 0,
      issuesWithWin: 0,
      jilinSharePct: 0,
      nationalFirstPrizes: 0,
      byYear: [],
      recent: [],
      coverage: { from: "", to: "", issues: 0, note: "history.json 读取失败，localWins 暂不可用" },
    };
    log("[warn] 统计 localWins 失败：" + err.message);
  }

  // 6.7 组装 monitoring
  const monitoring = {
    enabled: true,
    interval: "每日",
    region: REGION_CONFIG.monitored,
    regionConfigFile: "config/regions.json",
    status: overall,
    lastCheck: startedAt,
    checkedAt: startedAt,
    okSources: okCount,
    totalSources: total,
    editable: true,
    configFile: "config/jilin-sources.json",
    usingConfig: fs.existsSync(SOURCES_CONFIG_FILE),
    envOverride: Boolean(process.env.JILIN_SOURCE_URLS),
    historyError: historyError || undefined,
    sources: results.map((r) => {
      const prev = state.sources && state.sources[r.id];
      return {
        id: r.id,
        name: r.name,
        url: r.url,
        type: r.type,
        status: r.status === "ok" ? "ok" : r.error && r.error.includes("offline") ? "skipped" : "failed",
        lastCheck: r.checkedAt,
        httpStatus: r.httpStatus,
        itemCount: r.status === "ok" ? r.items.length : prev && Array.isArray(prev.items) ? prev.items.length : 0,
        error: r.error || "",
        dns: r.dns || "",
        note: r.note,
      };
    }),
  };

  // 6.8 全部失败：按约定只更新 lastCheck / monitoring.status，保留旧文件其余内容
  let data;
  if (allFailed && existing) {
    data = existing;
    data.updatedAt = startedAt;
    data.monitoring = Object.assign({}, existing.monitoring, {
      status: "degraded",
      lastCheck: startedAt,
      checkedAt: startedAt,
      okSources: okCount,
      totalSources: total,
      editable: true,
      region: REGION_CONFIG.monitored,
      regionConfigFile: "config/regions.json",
      configFile: "config/jilin-sources.json",
      usingConfig: fs.existsSync(SOURCES_CONFIG_FILE),
      envOverride: Boolean(process.env.JILIN_SOURCE_URLS),
      historyError: historyError || (existing.monitoring && existing.monitoring.historyError),
      sources: monitoring.sources,
    });
    if (localWins && typeof localWins.totalCount === "number") data.localWins = localWins;
    data.region = REGION_CONFIG.monitored;
    data.monitoredRegion = REGION_CONFIG.monitored;
    data.regionConfig = {
      monitored: REGION_CONFIG.monitored,
      defaultRegion: REGION_CONFIG.defaultRegion,
      autoDetect: REGION_CONFIG.autoDetect,
      regions: REGION_CONFIG.regions.map((r) => ({ name: r.name, official: r.official })),
    };
    log("[degraded] 全部来源抓取失败：保留旧 data/jilin.js 内容，仅更新 lastCheck/status。");
  } else {
    const isMonitoredJilin = REGION_CONFIG.monitored === "吉林";
    const regionPolicies = isMonitoredJilin
      ? BASE_POLICIES.concat(autoPolicies)
      : BASE_POLICIES.filter((p) => p && p.level !== "省级").concat(autoPolicies);
    const regionWelfare = isMonitoredJilin
      ? BASE_WELFARE
      : {
          fundSummary:
            "公益金明细目前仅内置吉林省数据；" + REGION_CONFIG.monitored +
            " 的公益金公告可在其省级财政厅 / 民政厅官网查阅，或在 config/regions.json 中补充 official 入口后自行核对。",
          fundraising: [],
          allocations: [],
          projects: [],
        };
    data = {
      updatedAt: startedAt,
      region: REGION_CONFIG.monitored,
      monitoredRegion: REGION_CONFIG.monitored,
      monitoring,
      regionConfig: {
        monitored: REGION_CONFIG.monitored,
        defaultRegion: REGION_CONFIG.defaultRegion,
        autoDetect: REGION_CONFIG.autoDetect,
        regions: REGION_CONFIG.regions.map((r) => ({ name: r.name, official: r.official })),
      },
      policies: regionPolicies,
      welfare: regionWelfare,
      localWins,
      rules: buildRegionRules(MONITORED_REGION, isMonitoredJilin),
      alerts: finalizeAlerts(alerts),
    };
  }

  // 6.9 写入
  const writeInfo = validateAndWrite(data);

  // 6.10 状态持久化（在写入成功后）
  state.lastCheck = startedAt;
  state.updatedAt = startedAt;
  state.sources = updatedSourcesState;
  state.autoPolicies = autoPolicies;
  state.alerts = finalizeAlerts(alerts);
  state.lastSsqIssue = state.lastSsqIssue || null;
  saveState(state);

  // 6.11 摘要
  const found = results.reduce((n, r) => n + r.items.length, 0);
  const lines = [
    "====== fetch_jilin 运行摘要 ======",
    "时间: " + startedAt,
    "来源: " + okCount + "/" + total + " 成功" + (allFailed ? "（全部失败，degraded）" : overall === "partial" ? "（部分失败，partial）" : "（ok）"),
    "本次抓取条目: " + found + "；新增条目: " + effectiveNew.length + "（首轮建立基线时记为 0）",
    "自动采集政策: " + autoPolicies.length + " 条（本次新增 " + addedPolicies + "）；内置政策: " + BASE_POLICIES.length + " 条",
    "告警: " + state.alerts.length + " 条（本次新增 " + addedAlerts + "）",
    "本地一等奖: 累计 " + localWins.totalCount + " 注 / " + localWins.issuesWithWin + " 期；近30天 " + localWins.count30d + " 注；占全国 " + localWins.jilinSharePct + "%",
    "输出: " + OUT_FILE + (writeInfo.written ? "（已写入，JS 长度 " + writeInfo.bytes + " 字符，vm 校验通过）" : "（dry-run 未写入）"),
    "状态: " + STATE_FILE,
  ];
  for (const line of lines) console.log(line);

  const failed = results.filter((r) => r.status !== "ok");
  if (failed.length) {
    log("失败来源明细:");
    for (const f of failed) log("  - " + f.name + ": " + f.error + (f.dns ? "（DNS: " + f.dns + "）" : ""));
  }

  if (allFailed && !existing) {
    // 首次运行且全失败：仍生成基线文件（标记 degraded），保证前端可读
    log("[warn] 首次运行且全部来源失败，已用内置基线生成 data/jilin.js，monitoring.status=degraded。");
  }
  process.exitCode = 0;
}

main().catch((err) => {
  console.error("[fetch_jilin] 运行失败：" + (err && err.stack ? err.stack : err));
  process.exitCode = 1;
});
