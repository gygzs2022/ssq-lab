# 双色球分析站 — 团队接口契约 (v1)

工作目录: 项目根目录。所有文件均为 UTF-8。页面为纯静态, **不依赖任何外网 CDN**, 必须能用 `file://` 直接双击打开 (即数据通过 `<script src="data/*.js">` 注入 window 全局变量, 不强制 fetch)。

## 1. 数据层 (Lead 维护, 只读给其他人)

`data/history.json` 与 `data/history.js` (`window.__SSQ_DATA__ = {..}`) 内容相同:

```json
{
  "updatedAt": "2026-11-10T17:52:04.230Z",
  "meta": { "count": 2394, "range": ["2011001","2026129"], "latest": { "...one draw..." }, "sources": ["..."] },
  "draws": [
    {
      "issue": "2026129",          // 7位期号, 字符串
      "date": "2026-11-10",        // YYYY-MM-DD
      "week": "二",
      "red": [3,9,16,20,25,30],    // 6个, 升序, 1-33
      "blue": 5,                   // 1-16
      "sales": 409899552,          // 销售额(元), 2011-2012 为 null
      "pool": 1134076885,          // 奖池(元), 2011-2012 为 null
      "addMoney": 20000000,        // 派奖金额
      "provinces": "河北1注，辽宁2注，...",  // 一等奖分布(仅一等奖)
      "prizes": [ {"lvl":1,"wins":47,"money":2127659}, ... ], // 1-6等, 2011-2012 为空数组
      "note": ""
    }
  ]
}
```
draws 按期号升序, 已通过校验 (无重复/无缺口/6红不重复)。当前 2394 期, 2011-01-02 ~ 2026-11-10。

## 2. 计算引擎 (分析员维护: `assets/engine.js`)

暴露 `window.SSQEngine`, 纯函数、无 DOM 依赖、无第三方库。前端只允许调用下面这些方法:

```js
window.SSQEngine = {
  VERSION: "1.0.0",

  // draws = data.draws 数组
  computeStats(draws) => {
    count, firstIssue, lastIssue, yearCounts: [{year, n}],
    redFreq: [ {n:1..33, all:次数, allRate, last30, last50, last100,
                omission: 当前遗漏, maxOmission, avgGap, hotScore} ],   // 33项
    blueFreq:[ {n:1..16, all, allRate, last30, last50, last100, omission, maxOmission, avgGap} ], // 16项
    sum:  {mean, sd, min, max, hist:[{bucket:"60-69", n}], hotBand, coverage68},  // 和值分布
    span: {mean, hist},
    oddEven: [{pattern:"3:3", n, rate}],        // 奇:偶
    bigSmall:[{pattern:"3:3", n, rate}],        // 大(17-33):小(1-16)
    zones:   [{pattern:"2:2:2", n, rate}],      // 一区1-11/二区12-22/三区23-33
    ac:      [{v:0..10, n, rate}],
    consecutive: {noneRate, onePairRate, twoPairRate, ...},
    repeatLast: [{n:0..3, count, rate}],        // 与上期重号个数
    blueShape: {oddRate, bigRate, sizeDist, sumTop},
    jackpot: [{issue, wins, money}],            // 历史一等奖
    sales: {avg, latest, trend}, pool: {latest, avg, max},
    lastDraw: drawObj
  },

  // 生成下期推荐 (纯确定性: 同一 draws+issue 必须得到同一结果)
  recommend(draws, targetIssue) => {
    targetIssue: "2026130",
    baseIssue: "2026129",
    single: { red:[6个], blue:1, cost:2, score, rationale:[ "…","…" ] },
    sevenTwo: { red:[7个], blue:[2个], cost:28, bets:14,
                rationale:[ "…","…" ],
                combos:[ {red:[6], blue:1}, ...14注 ] },
    filters: { sumRange:[..], spanRange:[..], oddEven:"...", zone:"...", ac:"..." },
    hitStats: { redHitAvg, blueHitRate, nBacktest },   // 回测指标, 可选
    disclaimer: "…"
  },

  backtest(draws, opts) => {
    n, windows:[30,50,100],
    single: {avgRedHits, blueHitRate, prizeBreakdown:{...}, roiPct},
    random: {avgRedHits, blueHitRate, prizeBreakdown:{...}, roiPct},
    sevenTwo: {...}
  },

  // 复制用文本
  format: {
    single(rec)      => "03 09 16 20 25 30 + 05",
    sevenTwoRed(rec) => "01 02 03 04 05 06 07",
    sevenTwoBlue(rec)=> "03 11",
    combos(rec)      => "03 09 16 20 25 30 + 05\n..."   // 14行
  }
}
```

页面必须对引擎做容错: `if (!window.SSQEngine) 显示降级提示`, 不得因引擎异常白屏。

## 3. 吉林专区数据 (`data/jilin.js`, 由吉林研究员维护)

```js
window.__JL__ = {
  updatedAt: "…",
  region: "吉林省",
  monitoring: { enabled:true, interval:"每日", sources:[{name,url,type,lastCheck}] },
  policies: [ {id, title, date:"YYYY-MM-DD", source, url, level:"国家/省级", summary, tags:["派奖","公益金","兑奖"]} ],
  welfare:  { fundSummary:"…", allocations:[{year, total, detail:[{item, amount, note}]}], projects:[{name, year, money, desc}] },
  localWins:{ count30d, totalCount, recent:[{issue,date,n,amount}], jilinSharePct },
  rules:    { drawTime:"每周二、四、日 21:15", claim:"60个自然日内", topPrize:"吉林福彩中心兑奖", ... },
  alerts:   [ {date, level, title, content} ]
}
```

## 4. 前端 (`index.html` + `assets/app.js` + `assets/styles.css`, 由前端工程师维护)

- 中文界面, 现代深色+浅色主题, 自绘 SVG/Canvas 图表 (禁止外链 CDN)。
- 必须包含: 最新开奖卡片 / 下期倒计时 / **2元单式推荐 + 一键复制** / **7+2 (28元) 推荐 + 一键复制 (含14注明细复制)** / 15年趋势图表 / 红蓝球频次与遗漏 / 概率分析(期望值、中奖概率表、返奖率) / 吉林双色球专区 / 每期分析归档(若 `data/periods/index.js` 存在则展示) / 数据来源与免责声明。
- 复制按钮: `navigator.clipboard.writeText` + `document.execCommand('copy')` 降级 + 复制成功 toast 提示。
- 数据刷新: 提供"刷新数据"按钮, 通过重新注入 `data/history.js?t=Date.now()` 实现 (兼容 file://), 显示最后更新时间。
- 推荐为 2026-11-12 第 2026130 期 (周四)。倒计时目标: 最近一个周二/四/日 21:15。

## 5. 文件归属 (写入范围, 不要越界)

| 负责人 | 写入文件 |
|---|---|
| Lead | `scripts/fetch_ssq.mjs`, `data/history.*`, `server.mjs`, `README.md`, `CONTRACT.md`, `start.bat` |
| 分析员 | `assets/engine.js`, `scripts/analyze.mjs`, `reports/probability.md`, `data/stats.json`, `data/periods/*` |
| 前端 | `index.html`, `assets/app.js`, `assets/styles.css` |
| 吉林 | `data/jilin.js`, `scripts/fetch_jilin.mjs`, `reports/jilin-policy.md` |
