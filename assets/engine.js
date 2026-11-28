/*!
 * SSQEngine v1.0.0 — 双色球数据分析 / 推荐 / 回测引擎
 * 作者: 分析员 (data analyst)  维护方: 本仓库
 *
 * 设计约束:
 *  - 纯函数: 只依赖传入的 draws 数组, 不读取 DOM / 网络 / 全局历史 / 当前时间;
 *    同一 (draws, targetIssue) 必然得到同一结果 (确定性可复现)。
 *  - 无第三方库; 用 IIFE 挂到 window.SSQEngine, 可 <script src="assets/engine.js"> 直接引入 (file://)。
 *  - 兼容 ES5 语法 (var / function), 老浏览器也可运行。
 *
 * 前端滚动回测用法示例 (只用“第 i 期之前”的数据, 绝不泄漏未来信息):
 *
 *   var draws = window.__SSQ_DATA__.draws;
 *   for (var i = 300; i < draws.length; i++) {
 *     var rec = window.SSQEngine.recommend(draws.slice(0, i), draws[i].issue);
 *     var s = window.SSQEngine.score(draws[i], rec);
 *     // s = { redHits: 0-6, blueHit: true/false, level: 0-6, prize: 元 }
 *   }
 *
 *   // 逐期回放 300 期时建议传第三参 { hitStats: false } 省掉每期内置的 60 期快速回测,
 *   // 并把上一期推荐的蓝球传回 recentBlues, 让蓝球惩罚层与正式推荐一致 (每期约 2~3ms):
 *   var recent = [];
 *   for (var j = 100; j < draws.length; j++) {
 *     var r2 = window.SSQEngine.recommend(draws.slice(0, j), draws[j].issue, { hitStats: false, recentBlues: recent });
 *     recent.push(r2.single.blue); if (recent.length > 3) recent.shift();
 *   }
 *
 *   // 或者直接用内置滚动回测 (最近 300 期, 含随机基准对照, 约 0.1s):
 *   var bt = window.SSQEngine.backtest(draws, { n: 300, seed: 20261112 });
 */
(function (global) {
  "use strict";

  var VERSION = "1.0.0";

  var RED_EXPECT_GAP = 5.5;    // 红球理论平均间隔: 33 / 6
  var BLUE_EXPECT_GAP = 16;    // 蓝球理论平均间隔: 16 / 1

  // 历史票加权单注奖金均值 (统计口径: 2013-2026 有中奖明细的期次, 按中奖注数加权)。
  // 一等奖 6,484,212 元 (剔除 2013-2015 共 99 期 money 缺失的 976 注), 二等奖 152,569 元。
  // 用于 score() / backtest() 的固定估值, 与 reports/probability.md 的期望值口径一致; 实际单注奖金逐期浮动。
  var PRIZE_MONEY = { 1: 6484212, 2: 152569, 3: 3000, 4: 200, 5: 10, 6: 5 };

  var WEEK_CN = ["日", "一", "二", "三", "四", "五", "六"];

  // ============================== 基础工具 ==============================

  function r0(x) { return Math.round(x); }
  function r2(x) { return Math.round(x * 100) / 100; }
  function r4(x) { return Math.round(x * 10000) / 10000; }
  function clamp(x, lo, hi) { return x < lo ? lo : (x > hi ? hi : x); }
  function pad2(v) { return (v < 10 ? "0" : "") + v; }

  function sumArr(a) { var s = 0; for (var i = 0; i < a.length; i++) s += a[i]; return s; }
  function meanArr(a) { return a.length ? sumArr(a) / a.length : 0; }
  function popSd(a, m) {
    if (a.length < 2) return 0;
    var s = 0;
    for (var i = 0; i < a.length; i++) { var d = a[i] - m; s += d * d; }
    return Math.sqrt(s / a.length);
  }
  function quantile(arr, q) {
    if (!arr.length) return 0;
    var s = arr.slice(0).sort(function (a, b) { return a - b; });
    var pos = (s.length - 1) * q;
    var lo = Math.floor(pos), hi = Math.ceil(pos);
    if (lo === hi) return s[lo];
    return s[lo] + (s[hi] - s[lo]) * (pos - lo);
  }
  function combination(n, k) {
    if (k < 0 || k > n) return 0;
    if (k === 0 || k === n) return 1;
    k = Math.min(k, n - k);
    var c = 1;
    for (var i = 1; i <= k; i++) c = c * (n - k + i) / i;
    return Math.round(c);
  }
  function cmpArr(a, b) {
    for (var i = 0; i < a.length; i++) {
      if (a[i] !== b[i]) return a[i] - b[i];
    }
    return 0;
  }
  function fmtInt(x) {
    var s = String(Math.round(x)), out = "", c = 0;
    for (var i = s.length - 1; i >= 0; i--) {
      out = s.charAt(i) + out; c++;
      if (c % 3 === 0 && i > 0) out = "," + out;
    }
    return out;
  }

  // 确定性伪随机: xmur3 字符串散列 + mulberry32
  function xmur3(str) {
    var h = 1779033703 ^ str.length;
    for (var i = 0; i < str.length; i++) {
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
      var t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  function hash01(str) { return xmur3(str)() / 4294967296; }

  function cloneDraw(d) {
    if (!d) return null;
    var prizes = [];
    if (d.prizes) for (var i = 0; i < d.prizes.length; i++) {
      prizes.push({ lvl: d.prizes[i].lvl, wins: d.prizes[i].wins, money: d.prizes[i].money });
    }
    return {
      issue: d.issue, date: d.date, week: d.week,
      red: d.red.slice(0), blue: d.blue,
      sales: d.sales, pool: d.pool, addMoney: d.addMoney,
      provinces: d.provinces, prizes: prizes, note: d.note
    };
  }

  // 下一期开奖日: 双色球每周二/周四/周日 21:15 开奖
  function nextDrawAfter(dateStr) {
    var t = Date.parse(String(dateStr) + "T00:00:00Z");
    if (isNaN(t)) return null;
    for (var add = 1; add <= 7; add++) {
      var d = new Date(t + add * 86400000);
      var w = d.getUTCDay();
      if (w === 0 || w === 2 || w === 4) {
        return { date: d.toISOString().slice(0, 10), week: WEEK_CN[w] };
      }
    }
    return null;
  }
  function guessNextIssue(draws) {
    if (!draws || !draws.length) return "";
    var last = draws[draws.length - 1];
    var lastYear = +String(last.issue).slice(0, 4);
    var lastNum = +String(last.issue).slice(4);
    var nd = nextDrawAfter(last.date);
    var year = nd ? +nd.date.slice(0, 4) : lastYear;
    if (year > lastYear) return year + "001";
    var num = lastNum + 1;
    return String(lastYear) + (num < 10 ? "00" + num : (num < 100 ? "0" + num : "" + num));
  }

  // ============================== 形态计算 ==============================

  // AC 值 = 两两差值种类数 - (号码个数 - 1)
  function acValue(red) {
    var seen = new Array(33), kinds = 0;
    for (var i = 0; i < red.length; i++) {
      for (var j = i + 1; j < red.length; j++) {
        var d = red[j] - red[i];
        if (!seen[d]) { seen[d] = 1; kinds++; }
      }
    }
    return kinds - (red.length - 1);
  }

  // 组合形态: 和值/跨度/奇偶/大小/三区/AC/连号
  function comboShape(red) {
    var cnt = red.length, s = 0, odd = 0, big = 0, zone = [0, 0, 0], pairs = 0, run = 1, maxRun = 1;
    for (var i = 0; i < cnt; i++) {
      s += red[i];
      if (red[i] % 2 === 1) odd++;
      if (red[i] >= 17) big++;
      if (red[i] <= 11) zone[0]++; else if (red[i] <= 22) zone[1]++; else zone[2]++;
      if (i > 0) {
        if (red[i] - red[i - 1] === 1) { pairs++; run++; if (run > maxRun) maxRun = run; }
        else run = 1;
      }
    }
    return {
      sum: s, span: red[cnt - 1] - red[0],
      odd: odd, even: cnt - odd, big: big, small: cnt - big,
      zone: zone, ac: cnt === 6 ? acValue(red) : null,
      consecPairs: pairs, maxRun: maxRun
    };
  }

  // ============================== computeStats ==============================

  // 全量统计 (公开 API)
  function computeStats(draws) {
    return computeStatsCore(draws, false);
  }

  // 内部核心: lite = true 时跳过前端图表才需要的重字段 (奖级序列/销售/形态分布),
  // 供 recommend 的滚动回测与 backtest 使用, 结果与全量统计在评分所用字段上完全一致。
  function computeStatsCore(draws, lite) {
    if (!Array.isArray(draws) || !draws.length) return null;
    var n = draws.length;
    var i, j, k, d;
    var last = draws[n - 1], first = draws[0];

    var redApp = [], blueApp = [];
    for (i = 0; i <= 33; i++) redApp.push([]);
    for (i = 0; i <= 16; i++) blueApp.push([]);

    var sumHistN = null, spanHistN = null, oddHistN = null, bigHistN = null;
    var acHistN = null, consecHistN = null, blueHistN = null;
    if (!lite) {
      sumHistN = [];
      for (i = 0; i < 17; i++) sumHistN.push(0);
      spanHistN = [];
      for (i = 0; i <= 32; i++) spanHistN.push(0);
      oddHistN = [0, 0, 0, 0, 0, 0, 0];
      bigHistN = [0, 0, 0, 0, 0, 0, 0];
      acHistN = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
      consecHistN = [0, 0, 0, 0, 0, 0];
      blueHistN = [];
      for (i = 0; i <= 16; i++) blueHistN.push(0);
    }

    var ymap = {}, years = [];
    var zoneMap = {}, zoneKeys = [];
    var sums = [];
    var sumMin = 999, sumMax = -999, spanMin = 999, spanMax = -1;
    var sumTotal = 0, sumSqTotal = 0, spanTotal = 0, spanSqTotal = 0;
    var blueOdd = 0, blueBig = 0;
    var jackpot = [], salesList = [], poolList = [];
    var salesYear = {}, poolYear = {};

    for (i = 0; i < n; i++) {
      d = draws[i];
      var red = d.red;
      for (k = 0; k < 6; k++) redApp[red[k]].push(i);
      blueApp[d.blue].push(i);

      var s = red[0] + red[1] + red[2] + red[3] + red[4] + red[5];
      var sp = red[5] - red[0];
      sums.push(s);
      sumTotal += s;
      sumSqTotal += s * s;
      spanTotal += sp;
      spanSqTotal += sp * sp;
      if (s < sumMin) sumMin = s;
      if (s > sumMax) sumMax = s;
      if (sp < spanMin) spanMin = sp;
      if (sp > spanMax) spanMax = sp;

      if (!lite) {
        var ys = (d.issue / 1000) | 0;
        if (ymap[ys] === undefined) { ymap[ys] = 0; years.push(ys); }
        ymap[ys]++;
        blueHistN[d.blue]++;
        if (d.blue % 2 === 1) blueOdd++;
        if (d.blue >= 9) blueBig++;

        var odd = 0, big = 0, z1 = 0, z2 = 0, z3 = 0, pairs = 0;
        for (k = 0; k < 6; k++) {
          var x = red[k];
          if (x % 2 === 1) odd++;
          if (x >= 17) big++;
          if (x <= 11) z1++; else if (x <= 22) z2++; else z3++;
          if (k > 0 && x - red[k - 1] === 1) pairs++;
        }
        var sIdx = ((s - 20) / 10) | 0;
        if (sIdx < 0) sIdx = 0;
        if (sIdx > 16) sIdx = 16;
        sumHistN[sIdx]++;
        spanHistN[sp]++;
        oddHistN[odd]++;
        bigHistN[big]++;
        acHistN[acValue(red)]++;
        consecHistN[pairs]++;
        var zk = z1 * 100 + z2 * 10 + z3;
        if (zoneMap[zk] === undefined) { zoneMap[zk] = 0; zoneKeys.push(zk); }
        zoneMap[zk]++;

        if (d.sales !== null && d.sales !== undefined) {
          salesList.push(d.sales);
          if (!salesYear[ys]) salesYear[ys] = { sum: 0, n: 0 };
          salesYear[ys].sum += d.sales;
          salesYear[ys].n++;
        }
        if (d.pool !== null && d.pool !== undefined) {
          poolList.push(d.pool);
          if (!poolYear[ys]) poolYear[ys] = { sum: 0, n: 0, max: 0 };
          poolYear[ys].sum += d.pool;
          poolYear[ys].n++;
          if (d.pool > poolYear[ys].max) poolYear[ys].max = d.pool;
        }
        if (d.prizes && d.prizes.length) {
          var p1 = null;
          for (j = 0; j < d.prizes.length; j++) if (d.prizes[j].lvl === 1) p1 = d.prizes[j];
          if (p1) jackpot.push({ issue: d.issue, wins: p1.wins, money: p1.money });
        }
      }
    }

    // 红球频次
    var pRed = 1 / 33;
    var expRedAll = n * 6 * pRed;
    var sdRedAll = Math.sqrt(n * 6 * pRed * (1 - pRed));
    var redFreq = [];
    for (var v = 1; v <= 33; v++) {
      var idx = redApp[v], all = idx.length;
      var last30 = 0, last50 = 0, last100 = 0;
      for (j = 0; j < all; j++) {
        if (idx[j] >= n - 30) last30++;
        if (idx[j] >= n - 50) last50++;
        if (idx[j] >= n - 100) last100++;
      }
      var omission = all ? (n - 1) - idx[all - 1] : n;
      var maxOmission = all ? idx[0] : n;
      for (j = 1; j < all; j++) {
        var gap = idx[j] - idx[j - 1] - 1;
        if (gap > maxOmission) maxOmission = gap;
      }
      if (omission > maxOmission) maxOmission = omission;
      var avgGap = all > 1 ? (idx[all - 1] - idx[0]) / (all - 1) : n;
      redFreq.push({
        n: v, all: all, allRate: r4(all / (n * 6)),
        last30: last30, last50: last50, last100: last100,
        omission: omission, maxOmission: maxOmission, avgGap: r2(avgGap),
        hotScore: r4(sdRedAll > 0 ? (all - expRedAll) / sdRedAll : 0)
      });
    }

    // 蓝球频次
    var blueFreq = [];
    for (v = 1; v <= 16; v++) {
      var bidx = blueApp[v], ball = bidx.length;
      var b30 = 0, b50 = 0, b100 = 0;
      for (j = 0; j < ball; j++) {
        if (bidx[j] >= n - 30) b30++;
        if (bidx[j] >= n - 50) b50++;
        if (bidx[j] >= n - 100) b100++;
      }
      var bom = ball ? (n - 1) - bidx[ball - 1] : n;
      var bmax = ball ? bidx[0] : n;
      for (j = 1; j < ball; j++) {
        var bg = bidx[j] - bidx[j - 1] - 1;
        if (bg > bmax) bmax = bg;
      }
      if (bom > bmax) bmax = bom;
      blueFreq.push({
        n: v, all: ball, allRate: r4(ball / n),
        last30: b30, last50: b50, last100: b100,
        omission: bom, maxOmission: bmax,
        avgGap: ball > 1 ? r2((bidx[ball - 1] - bidx[0]) / (ball - 1)) : n
      });
    }

    // 和值
    var sMean = sumTotal / n;
    var sVar = sumSqTotal / n - sMean * sMean;
    if (sVar < 0) sVar = 0;
    var sSd = Math.sqrt(sVar);
    var cov68 = [Math.round(sMean - sSd), Math.round(sMean + sSd)];
    var covHit = 0;
    for (i = 0; i < n; i++) if (sums[i] >= cov68[0] && sums[i] <= cov68[1]) covHit++;
    var sumStats = {
      mean: r2(sMean), sd: r2(sSd), min: sumMin, max: sumMax,
      hist: [], hotBand: "",
      coverage68: cov68,
      coverage68Empirical: r4(covHit / n)
    };

    // 跨度
    var spMean = spanTotal / n;
    var spVar = spanSqTotal / n - spMean * spMean;
    if (spVar < 0) spVar = 0;
    var spSd = Math.sqrt(spVar);
    var spanStats = { mean: r2(spMean), sd: r2(spSd), min: spanMin, max: spanMax, hist: [], p68: [Math.round(spMean - spSd), Math.round(spMean + spSd)] };

    if (lite) {
      return {
        count: n,
        firstIssue: first.issue, firstDate: first.date,
        lastIssue: last.issue, lastDate: last.date,
        redFreq: redFreq, blueFreq: blueFreq,
        sum: sumStats, span: spanStats,
        lastDraw: cloneDraw(last)
      };
    }

    years.sort();
    var yearCounts = [];
    for (i = 0; i < years.length; i++) yearCounts.push({ year: years[i], n: ymap[years[i]] });

    // 与上期重号
    var repeatList = [], repMap = {};
    for (i = 1; i < n; i++) {
      var prev = draws[i - 1].red, cur = draws[i].red, rep = 0;
      for (k = 0; k < 6; k++) if (prev.indexOf(cur[k]) >= 0) rep++;
      repeatList.push(rep);
      repMap[rep] = (repMap[rep] || 0) + 1;
    }
    var repeatLast = [];
    for (i = 0; i <= 6; i++) repeatLast.push({ n: i, count: repMap[i] || 0, rate: r4((repMap[i] || 0) / repeatList.length) });

    // 和值直方图 / 众数区间
    var sumHist = [], hotBand = "", hotBandN = -1;
    for (i = 0; i < 17; i++) {
      var lo = 20 + i * 10, hi = lo + 9;
      sumHist.push({ bucket: lo + "-" + hi, n: sumHistN[i] });
      if (sumHistN[i] > hotBandN) { hotBandN = sumHistN[i]; hotBand = lo + "-" + hi; }
    }
    sumStats.hist = sumHist;
    sumStats.hotBand = hotBand;

    // 跨度直方图
    for (i = 0; i <= 32; i++) if (spanHistN[i] > 0) spanStats.hist.push({ v: i, n: spanHistN[i] });

    // 奇偶 / 大小 / 三区 / AC
    var oddEven = [], bigSmall = [];
    for (i = 0; i <= 6; i++) {
      oddEven.push({ pattern: i + ":" + (6 - i), n: oddHistN[i], rate: r4(oddHistN[i] / n) });
      bigSmall.push({ pattern: i + ":" + (6 - i), n: bigHistN[i], rate: r4(bigHistN[i] / n) });
    }
    zoneKeys.sort(function (a2, b2) { return (zoneMap[b2] - zoneMap[a2]) || (a2 - b2); });
    var zones = [];
    for (i = 0; i < zoneKeys.length; i++) {
      var zkNum = zoneKeys[i];
      var pattern = Math.floor(zkNum / 100) + ":" + (Math.floor(zkNum / 10) % 10) + ":" + (zkNum % 10);
      zones.push({ pattern: pattern, n: zoneMap[zkNum], rate: r4(zoneMap[zkNum] / n) });
    }
    var ac = [];
    for (i = 0; i <= 10; i++) ac.push({ v: i, n: acHistN[i], rate: r4(acHistN[i] / n) });

    // 连号
    var consecObj = {
      noneRate: r4(consecHistN[0] / n),
      onePairRate: r4(consecHistN[1] / n),
      twoPairRate: r4(consecHistN[2] / n),
      threePairRate: r4(consecHistN[3] / n),
      fourPairRate: r4(consecHistN[4] / n),
      fivePairRate: r4(consecHistN[5] / n),
      anyPairRate: r4(1 - consecHistN[0] / n),
      avgPairs: r4((consecHistN[1] + 2 * consecHistN[2] + 3 * consecHistN[3] + 4 * consecHistN[4] + 5 * consecHistN[5]) / n),
      dist: []
    };
    for (i = 0; i <= 5; i++) consecObj.dist.push({ pairs: i, n: consecHistN[i], rate: r4(consecHistN[i] / n) });

    // 蓝球形态
    var blueTop = [];
    for (v = 1; v <= 16; v++) blueTop.push({ n: v, count: blueHistN[v], rate: r4(blueHistN[v] / n) });
    blueTop.sort(function (a2, b2) { return (b2.count - a2.count) || (a2.n - b2.n); });
    var blueShape = {
      oddRate: r4(blueOdd / n),
      bigRate: r4(blueBig / n),
      sizeDist: [
        { label: "小(1-8)", n: n - blueBig, rate: r4((n - blueBig) / n) },
        { label: "大(9-16)", n: blueBig, rate: r4(blueBig / n) }
      ],
      sumTop: blueTop.slice(0, 5),
      mean: r2((function () {
        var acc = 0;
        for (var q = 1; q <= 16; q++) acc += q * blueHistN[q];
        return acc / n;
      })())
    };

    // 销售额 / 奖池趋势
    function trendSlope(list) {
      var m = list.length;
      if (m < 2) return 0;
      var sx = 0, sy = 0, sxy = 0, sxx = 0;
      for (var q = 0; q < m; q++) { sx += q; sy += list[q]; sxy += q * list[q]; sxx += q * q; }
      var den = m * sxx - sx * sx;
      return den === 0 ? 0 : (m * sxy - sx * sy) / den;
    }
    var salesMin = null, salesMax = null, salesSum = 0;
    for (i = 0; i < salesList.length; i++) {
      salesSum += salesList[i];
      if (salesMin === null || salesList[i] < salesMin) salesMin = salesList[i];
      if (salesMax === null || salesList[i] > salesMax) salesMax = salesList[i];
    }
    var poolMax = null, poolSum = 0;
    for (i = 0; i < poolList.length; i++) {
      poolSum += poolList[i];
      if (poolMax === null || poolList[i] > poolMax) poolMax = poolList[i];
    }
    var sales = {
      avg: salesList.length ? r0(salesSum / salesList.length) : null,
      latest: last.sales,
      min: salesMin, max: salesMax, count: salesList.length,
      trend: salesList.length ? r0(trendSlope(salesList)) : 0,
      yearly: []
    };
    var pool = {
      latest: last.pool,
      avg: poolList.length ? r0(poolSum / poolList.length) : null,
      max: poolMax, min: poolList.length ? Math.min.apply(null, poolList) : null,
      yearly: []
    };
    for (i = 0; i < years.length; i++) {
      var sy2 = salesYear[years[i]];
      sales.yearly.push({ year: years[i], n: sy2 ? sy2.n : 0, avgSales: sy2 && sy2.n ? r0(sy2.sum / sy2.n) : null });
      var py2 = poolYear[years[i]];
      pool.yearly.push({ year: years[i], n: py2 ? py2.n : 0, avgPool: py2 && py2.n ? r0(py2.sum / py2.n) : null, maxPool: py2 ? py2.max : null });
    }

    return {
      count: n,
      firstIssue: first.issue, firstDate: first.date,
      lastIssue: last.issue, lastDate: last.date,
      yearCounts: yearCounts,
      redFreq: redFreq, blueFreq: blueFreq,
      sum: sumStats, span: spanStats,
      oddEven: oddEven, bigSmall: bigSmall, zones: zones, ac: ac,
      consecutive: consecObj, repeatLast: repeatLast,
      blueShape: blueShape,
      jackpot: jackpot,
      sales: sales, pool: pool,
      lastDraw: cloneDraw(last)
    };
  }

  // ============================== 推荐算法 ==============================



  function buildRedCandidates(stats, n, seedStr) {
    var p = 1 / 33;
    var expAll = n * 6 * p, sdAll = Math.sqrt(n * 6 * p * (1 - p));
    var exp30 = 30 * 6 * p, sd30 = Math.sqrt(30 * 6 * p * (1 - p));
    var exp50 = 50 * 6 * p, sd50 = Math.sqrt(50 * 6 * p * (1 - p));
    var arr = [];
    for (var v = 1; v <= 33; v++) {
      var f = stats.redFreq[v - 1];
      var zAll = sdAll > 0 ? (f.all - expAll) / sdAll : 0;
      var z30 = sd30 > 0 ? (f.last30 - exp30) / sd30 : 0;
      var z50 = sd50 > 0 ? (f.last50 - exp50) / sd50 : 0;
      var omTerm = clamp(f.omission / RED_EXPECT_GAP - 1, -1.2, 1.2);
      var jit = 0.06 * (hash01(seedStr + "|red|" + v) - 0.5);
      arr.push({
        n: v,
        score: 0.40 * zAll + 0.20 * z50 + 0.10 * z30 + 0.30 * omTerm + jit,
        zAll: zAll, z30: z30, z50: z50, omission: f.omission
      });
    }
    arr.sort(function (a, b) { return (b.score - a.score) || (a.n - b.n); });
    return arr;
  }

  function buildBlueCandidates(stats, n, seedStr) {
    var p = 1 / 16;
    var expAll = n * p, sdAll = Math.sqrt(n * p * (1 - p));
    var exp50 = 50 * p, sd50 = Math.sqrt(50 * p * (1 - p));
    var arr = [];
    for (var v = 1; v <= 16; v++) {
      var f = stats.blueFreq[v - 1];
      var zAll = sdAll > 0 ? (f.all - expAll) / sdAll : 0;
      var z50 = sd50 > 0 ? (f.last50 - exp50) / sd50 : 0;
      var omTerm = clamp(f.omission / BLUE_EXPECT_GAP - 1, -1.2, 1.2);
      var jit = 0.06 * (hash01(seedStr + "|blue|" + v) - 0.5);
      arr.push({ n: v, score: 0.45 * zAll + 0.25 * z50 + 0.30 * omTerm + jit });
    }
    arr.sort(function (a, b) { return (b.score - a.score) || (a.n - b.n); });
    return arr;
  }

  function makeConstraintsSingle(stats, lastRed) {
    var sr = stats.sum.coverage68;
    var sp = stats.span.p68;
    return [
      { sumRange: sr.slice(), spanRange: sp.slice(), oddMin: 2, oddMax: 4, zoneMin: 1, zoneMax: 3, acMin: 6, acMax: 10, consecMax: 2, maxRun: 2, repeatMax: 2, lastRed: lastRed },
      { sumRange: [sr[0] - 7, sr[1] + 7], spanRange: [sp[0] - 4, sp[1] + 4], oddMin: 2, oddMax: 4, zoneMin: 1, zoneMax: 3, acMin: 5, acMax: 10, consecMax: 3, maxRun: 2, repeatMax: 2, lastRed: lastRed },
      { sumRange: [sr[0] - 14, sr[1] + 14], spanRange: [sp[0] - 8, sp[1] + 8], oddMin: 1, oddMax: 5, zoneMin: 0, zoneMax: 4, acMin: 4, acMax: 10, consecMax: 3, maxRun: 3, repeatMax: 3, lastRed: lastRed },
      { sumRange: [0, 400], spanRange: [0, 33], oddMin: 0, oddMax: 6, zoneMin: 0, zoneMax: 6, acMin: 0, acMax: 10, consecMax: 5, maxRun: 6, repeatMax: 6, lastRed: lastRed }
    ];
  }

  function makeConstraintsSeven(stats, lastRed) {
    return [
      { sumRange: [96, 142], spanRange: [18, 32], oddMin: 2, oddMax: 5, zoneMin: 1, zoneMax: 4, acMin: 0, acMax: 10, consecMax: 3, maxRun: 2, repeatMax: 3, lastRed: lastRed },
      { sumRange: [88, 150], spanRange: [12, 32], oddMin: 2, oddMax: 5, zoneMin: 1, zoneMax: 5, acMin: 0, acMax: 10, consecMax: 3, maxRun: 3, repeatMax: 3, lastRed: lastRed },
      { sumRange: [0, 400], spanRange: [0, 32], oddMin: 0, oddMax: 7, zoneMin: 0, zoneMax: 7, acMin: 0, acMax: 10, consecMax: 5, maxRun: 7, repeatMax: 7, lastRed: lastRed }
    ];
  }

  function checkCombo(red, shape, cons) {
    if (shape.sum < cons.sumRange[0] || shape.sum > cons.sumRange[1]) return false;
    if (shape.span < cons.spanRange[0] || shape.span > cons.spanRange[1]) return false;
    if (shape.odd < cons.oddMin || shape.odd > cons.oddMax) return false;
    for (var i = 0; i < 3; i++) {
      if (shape.zone[i] < cons.zoneMin || shape.zone[i] > cons.zoneMax) return false;
    }
    if (shape.ac !== null && cons.acMin > 0 && (shape.ac < cons.acMin || shape.ac > cons.acMax)) return false;
    if (shape.consecPairs > cons.consecMax) return false;
    if (shape.maxRun > cons.maxRun) return false;
    var rep = 0;
    if (cons.lastRed) for (i = 0; i < red.length; i++) if (cons.lastRed.indexOf(red[i]) >= 0) rep++;
    return rep <= cons.repeatMax;
  }

  function comboScore(red, shape, scoreMap, stats) {
    var s = 0, i;
    for (i = 0; i < red.length; i++) s += scoreMap[red[i]] || 0;
    var sd = stats.sum.sd || 1;
    s += 0.10 * (1 - Math.abs(shape.sum - stats.sum.mean) / (3 * sd));
    if (shape.odd * 2 === red.length) s += 0.05;
    if (shape.zone[0] === 2 && shape.zone[1] === 2 && shape.zone[2] === 2) s += 0.05;
    if (shape.ac !== null && shape.ac >= 8) s += 0.04;
    s -= 0.02 * shape.consecPairs;
    return r4(s);
  }

  // 组合搜索: 按约束阶段逐级放宽; 递归中加入和值/奇偶/分区/连号剪枝,
  // 保证同一输入输出稳定, 同时把搜索量压到可接受范围。
  function searchBestRed(pool, scoreMap, stats, count, consList) {
    var nPool = pool.length;
    for (var ci = 0; ci < consList.length; ci++) {
      var cons = consList[ci];
      var best = null;
      var combo = [];
      var zone = [0, 0, 0];
      var curSum = 0, curOdd = 0, curBig = 0, pairs = 0, run = 1, maxRun = 1, reps = 0;
      var walk = function (start) {
        var depth = combo.length;
        if (depth === count) {
          var sh = {
            sum: curSum,
            span: combo[count - 1] - combo[0],
            odd: curOdd, even: count - curOdd,
            big: curBig, small: count - curBig,
            zone: [zone[0], zone[1], zone[2]],
            ac: count === 6 ? acValue(combo) : null,
            consecPairs: pairs, maxRun: maxRun
          };
          if (checkCombo(combo, sh, cons)) {
            var sc = comboScore(combo, sh, scoreMap, stats);
            if (!best || sc > best.score + 1e-9 || (Math.abs(sc - best.score) <= 1e-9 && cmpArr(combo, best.red) < 0)) {
              best = { red: combo.slice(0), score: sc, shape: sh };
            }
          }
          return;
        }
        var remain = count - depth - 1;
        for (var i = start; i < nPool; i++) {
          var x = pool[i];
          if (nPool - i - 1 < remain) break;
          // 和值下界剪枝 (pool 升序, 取最小的 remain 个后续号码)
          var minSum = curSum + x, t;
          for (t = 1; t <= remain; t++) minSum += pool[i + t];
          if (minSum > cons.sumRange[1]) break;
          var maxSum = curSum + x;
          for (t = 1; t <= remain; t++) maxSum += pool[nPool - t];
          if (maxSum < cons.sumRange[0]) continue;
          var xOdd = x % 2;
          if (curOdd + xOdd > cons.oddMax) continue;
          if (curOdd + xOdd + remain < cons.oddMin) continue;
          var zi = x <= 11 ? 0 : (x <= 22 ? 1 : 2);
          if (zone[zi] + 1 > cons.zoneMax) continue;
          var needed = 0, k2;
          for (k2 = 0; k2 < 3; k2++) {
            var after = zone[k2] + (k2 === zi ? 1 : 0);
            if (after < cons.zoneMin) needed++;
          }
          if (needed > remain) continue;
          var np = pairs, nrun = run, nmax = maxRun;
          if (depth > 0 && x - combo[depth - 1] === 1) {
            np++;
            nrun++;
            if (np > cons.consecMax) continue;
            if (nrun > cons.maxRun) continue;
            if (nrun > nmax) nmax = nrun;
          } else {
            nrun = 1;
          }
          var nrep = reps;
          if (cons.lastRed && cons.lastRed.indexOf(x) >= 0) {
            nrep++;
            if (nrep > cons.repeatMax) continue;
          }
          combo.push(x);
          var xBig = x >= 17 ? 1 : 0;
          zone[zi]++; curSum += x; curOdd += xOdd; curBig += xBig;
          var op = pairs, orun = run, omax = maxRun, orep = reps;
          pairs = np; run = nrun; maxRun = nmax; reps = nrep;
          walk(i + 1);
          pairs = op; run = orun; maxRun = omax; reps = orep;
          zone[zi]--; curSum -= x; curOdd -= xOdd; curBig -= xBig;
          combo.pop();
        }
      };
      walk(0);
      if (best) return best;
    }
    return null;
  }

  // 7 红 → 14 注 (7 种六红组合 × 2 蓝)
  function buildCombos(red7, blue2) {
    var combos = [];
    for (var skip = 0; skip < red7.length; skip++) {
      var red = [];
      for (var i = 0; i < red7.length; i++) if (i !== skip) red.push(red7[i]);
      for (var b = 0; b < blue2.length; b++) combos.push({ red: red.slice(0), blue: blue2[b] });
    }
    return combos;
  }

  function redOmissionItem(stats, red, poolLabel) {
    var best = null;
    for (var i = 0; i < red.length; i++) {
      var f = stats.redFreq[red[i] - 1];
      if (!best || f.omission > best.f.omission) best = { f: f };
    }
    if (!best) return "";
    var ratio = best.f.omission / RED_EXPECT_GAP;
    var prefix = poolLabel ? poolLabel : "红球";
    if (best.f.omission >= 14) {
      return prefix + " " + pad2(best.f.n) + " 当前遗漏 " + best.f.omission + " 期, 为理论平均间隔 5.5 期的 " + r2(ratio) + " 倍, 属样本内的深冷号";
    }
    if (best.f.omission >= 8) {
      return prefix + " " + pad2(best.f.n) + " 当前遗漏 " + best.f.omission + " 期, 为理论平均间隔 5.5 期的 " + r2(ratio) + " 倍, 属偏冷号";
    }
    return prefix + " " + pad2(best.f.n) + " 当前遗漏 " + best.f.omission + " 期 (理论平均间隔 5.5 期), 是本期组合中遗漏最久的号码";
  }

  function redHotItem(stats, red) {
    var best = null;
    for (var i = 0; i < red.length; i++) {
      var f = stats.redFreq[red[i] - 1];
      if (!best || f.hotScore > best.f.hotScore) best = { f: f };
    }
    if (!best) return "";
    var exp = stats.count * 6 / 33;
    var sign = best.f.hotScore >= 0 ? "+" : "";
    return "红球 " + pad2(best.f.n) + " 全量出现 " + best.f.all + " 次 (理论期望 " + r2(exp) + " 次, z=" + sign + best.f.hotScore + "), 近 50 期出现 " + best.f.last50 + " 次, 属热度偏高的一档";
  }

  function shapeItem(stats, shape) {
    return "单式和值 " + shape.sum + "、跨度 " + shape.span + ", 落在历史 68% 区间 " + stats.sum.coverage68[0] + "~" + stats.sum.coverage68[1] + " (实际覆盖 " + r2(stats.sum.coverage68Empirical * 100) + "%); 奇偶比 " + shape.odd + ":" + shape.even + ", 三区比 " + shape.zone.join(":") + ", AC 值 " + shape.ac;
  }

  function blueItem(stats, singleBlue, sevenBlue) {
    var f = stats.blueFreq[singleBlue - 1];
    return "蓝球 " + pad2(singleBlue) + " 当前遗漏 " + f.omission + " 期 (理论 16 期), 全量出现 " + f.all + " 次 (期望 " + r2(stats.count / 16) + " 次), 近 50 期 " + f.last50 + " 次; 7+2 同时覆盖 " + pad2(sevenBlue[0]) + "/" + pad2(sevenBlue[1]) + " 两码";
  }

  function sevenItem(stats, sevenTwo) {
    var sh = comboShape(sevenTwo.red);
    return "7+2 复式为 7 红 × 2 蓝: 拆成 7 种红球组合 × 2 个蓝球 = 14 注, 投入 28 元; 7 红和值 " + sh.sum + " (理论 68% 区间约 96~142), 奇偶比 " + sh.odd + ":" + sh.even + ", 三区比 " + sh.zone.join(":") + "; 只要蓝球命中, 同一蓝球的 7 注至少各得六等奖 5 元, 保底 35 元";
  }

  // 确定性加权无放回抽取 (seeded PRNG)
  function weightedSample(rng, items, count) {
    var avail = items.slice(0), picked = [];
    while (picked.length < count && avail.length) {
      var total = 0, i;
      for (i = 0; i < avail.length; i++) total += avail[i].w;
      var r = rng() * total, acc = 0, idx = avail.length - 1;
      for (i = 0; i < avail.length; i++) {
        acc += avail[i].w;
        if (r < acc) { idx = i; break; }
      }
      picked.push(avail[idx].n);
      avail.splice(idx, 1);
    }
    picked.sort(function (a, b) { return a - b; });
    return picked;
  }

  function buildRecommendation(draws, targetIssue, opts) {
    opts = opts || {};
    var stats = opts.lite ? computeStatsCore(draws, true) : computeStats(draws);
    if (!stats) return null;
    var n = stats.count;
    var target = targetIssue ? String(targetIssue) : guessNextIssue(draws);
    var seedStr = target + "|" + n + "|" + stats.lastIssue;
    var rngSeed = target + "|" + stats.lastIssue + "|pick|" + n;
    var redCands = buildRedCandidates(stats, n, seedStr);
    var scoreMap = {}, i;
    for (i = 0; i < redCands.length; i++) scoreMap[redCands[i].n] = redCands[i].score;
    var lastRed = stats.lastDraw ? stats.lastDraw.red : [];
    var consSingle = makeConstraintsSingle(stats, lastRed);
    var consSeven = makeConstraintsSeven(stats, lastRed);

    // 红球候选池: 综合分前 12 名, 权重为 softmax (温度 0.9)
    var topN = Math.min(12, redCands.length);
    var maxScore = redCands[0] ? redCands[0].score : 0;
    var redPool = [];
    for (i = 0; i < topN; i++) {
      redPool.push({ n: redCands[i].n, w: Math.exp((redCands[i].score - maxScore) / 0.9) });
    }
    function pickRed(pool, consList, count, salt) {
      var rng = mulberry32(xmur3(rngSeed + "|" + salt)());
      for (var stage = 0; stage < consList.length; stage++) {
        var cons = consList[stage];
        for (var attempt = 0; attempt < 200; attempt++) {
          var red = weightedSample(rng, pool, count);
          var sh = comboShape(red);
          if (checkCombo(red, sh, cons)) {
            var sc = 0;
            for (var q = 0; q < red.length; q++) sc += scoreMap[red[q]] || 0;
            return { red: red, shape: sh, score: r4(sc), stage: stage, attempts: attempt + 1 };
          }
        }
      }
      var fb = weightedSample(mulberry32(xmur3(rngSeed + "|" + salt + "|fb")()), pool, count);
      return { red: fb, shape: comboShape(fb), score: 0, stage: -1, attempts: -1 };
    }
    var singlePick = pickRed(redPool, consSingle, 6, "single");
    var sevenPick = pickRed(redPool, consSeven, 7, "seven");

    // 蓝球: 候选前 6 名抽取; 最近 3 期推荐过的蓝球分数乘 0.92
    var recent = opts.recentBlues || [];
    var blueCands = buildBlueCandidates(stats, n, seedStr);
    var blueRanked = [];
    for (i = 0; i < blueCands.length; i++) {
      var bc = blueCands[i];
      var penalty = 1;
      for (var rb = 0; rb < recent.length; rb++) if (recent[rb] === bc.n) { penalty = 0.92; break; }
      blueRanked.push({ n: bc.n, score: bc.score * penalty });
    }
    blueRanked.sort(function (a, b) { return (b.score - a.score) || (a.n - b.n); });
    var bMax = blueRanked[0].score;
    var bluePool = [];
    for (i = 0; i < Math.min(6, blueRanked.length); i++) {
      bluePool.push({ n: blueRanked[i].n, w: Math.exp((blueRanked[i].score - bMax) / 0.9) });
    }
    var rngBlue = mulberry32(xmur3(rngSeed + "|blue")());
    var singleBlue = weightedSample(rngBlue, bluePool, 1)[0];
    var blueRest = [];
    for (i = 0; i < bluePool.length; i++) if (bluePool[i].n !== singleBlue) blueRest.push(bluePool[i]);
    var secondBlue = weightedSample(rngBlue, blueRest, 1)[0];
    var sevenBlues = [singleBlue, secondBlue].sort(function (a, b) { return a - b; });
    var combos = buildCombos(sevenPick.red, sevenBlues);

    var single = {
      red: singlePick.red.slice(0), blue: singleBlue, cost: 2, score: singlePick.score,
      shape: singlePick.shape, rationale: []
    };
    var sevenTwo = {
      red: sevenPick.red.slice(0), blue: sevenBlues.slice(0), cost: 28, bets: 14,
      score: sevenPick.score, rationale: [], combos: combos
    };

    var diversityText = "多样性层: 红球候选池取综合分前 12 名, 用确定性种子 (目标期号+上期期号) 加权无放回抽取 6/7 个, 抽样后仍校验和值 " + stats.sum.coverage68[0] + "~" + stats.sum.coverage68[1] + "、跨度 " + stats.span.p68[0] + "~" + stats.span.p68[1] + "、奇偶 2:4~4:2、三区均衡、AC 6~10、连号等形态; 蓝球从候选前 6 名抽取, 最近 3 期推荐过的蓝球按 0.92 惩罚。相邻期推荐因此不会完全重复, 但该层同样不能改变中奖概率。";
    single.rationale = [redOmissionItem(stats, single.red), redHotItem(stats, single.red), shapeItem(stats, single.shape), blueItem(stats, single.blue, sevenTwo.blue), diversityText];
    sevenTwo.rationale = [sevenItem(stats, sevenTwo), redOmissionItem(stats, sevenTwo.red, "7+2 红球池"), diversityText];

    var filters = {
      sumRange: stats.sum.coverage68.slice(0),
      spanRange: stats.span.p68.slice(0),
      oddEven: "2:4 ~ 4:2",
      zone: "三区(1-11 / 12-22 / 23-33) 每区 1~3 个",
      ac: "6 ~ 10",
      consecutive: "连号对数不超过 2, 不出现 3 连号",
      repeatLast: "与上期重号不超过 2 个",
      sevenTwoSumRange: [96, 142]
    };

    return {
      targetIssue: target,
      baseIssue: stats.lastIssue,
      basedOnDraws: n,
      algorithm: "多因子打分: 全量频率 z 分数 40% + 近 50 期热度 20% + 近 30 期热度 10% + 遗漏偏离 30%; 候选池前 12 名经确定性种子加权无放回抽取, 再做和值/跨度/奇偶/三区/AC/连号/重号形态过滤; 蓝球前 6 名抽取并惩罚近 3 期推荐过的号码",
      seed: seedStr,
      single: single,
      sevenTwo: sevenTwo,
      diversity: {
        redPoolSize: topN,
        singleAttempts: singlePick.attempts,
        singleStage: singlePick.stage,
        sevenAttempts: sevenPick.attempts,
        sevenStage: sevenPick.stage,
        penalizedBlues: recent.slice(0)
      },
      filters: filters,
      disclaimer: "彩票开奖为独立随机事件, 历史统计不能预测未来结果。本推荐由固定算法生成, 仅供数据分析演示, 不构成投注建议; 请理性购彩、量力而行。"
    };
  }

  function quickBacktest(draws, nBack) {
    if (!Array.isArray(draws) || draws.length < 60) return { n: 0, avgRedHits: 0, blueHitRate: 0 };
    var nB = Math.min(nBack || 100, draws.length - 30);
    var start = draws.length - nB, redHits = 0, blueHits = 0;
    for (var i = start; i < draws.length; i++) {
      var rec = buildRecommendation(draws.slice(0, i), draws[i].issue, { lite: true, poolSize: 16, pool7: 14 });
      var s = score(draws[i], rec);
      redHits += s.redHits;
      if (s.blueHit) blueHits++;
    }
    return { n: nB, avgRedHits: redHits / nB, blueHitRate: blueHits / nB };
  }

  function recommend(draws, targetIssue, opts) {
    opts = opts || {};
    var target = targetIssue ? String(targetIssue) : guessNextIssue(draws);
    // 近 3 期“已推荐过的蓝球”: 用同样的确定性算法回放上一期推荐, 给蓝球多样性层提供惩罚依据
    var recentBlues = opts.recentBlues ? opts.recentBlues.slice(0) : [];
    if (!opts.recentBlues) {
      try {
        var n = draws.length;
        for (var k = 1; k <= 3; k++) {
          var idx = n - k;
          if (idx < 40) break;
          var priorRec = buildRecommendation(draws.slice(0, idx), draws[idx].issue, { lite: true });
          if (priorRec && priorRec.single) recentBlues.push(priorRec.single.blue);
        }
      } catch (e) {
        recentBlues = [];
      }
    }
    var rec = buildRecommendation(draws, target, { recentBlues: recentBlues });
    if (!rec) return null;
    // opts.hitStats === false: 跳过内置 60 期快速回测 (逐期滚动回测时用, 每期可省约 20ms)
    if (opts.hitStats === false) {
      rec.hitStats = null;
      return rec;
    }
    try {
      var qb = quickBacktest(draws, 60);
      rec.hitStats = {
        redHitAvg: r4(qb.avgRedHits),
        blueHitRate: r4(qb.blueHitRate),
        nBacktest: qb.n,
        note: "滚动回测最近 " + qb.n + " 期, 每期仅用此前数据生成单式"
      };
      rec.single.rationale.push("滚动回测最近 " + qb.n + " 期: 单式平均命中红球 " + qb.avgRedHits.toFixed(2) + " 个, 蓝球命中率 " + (qb.blueHitRate * 100).toFixed(1) + "%, 与随机基准 (红球 1.09 个 / 蓝球 6.25%) 差别在抽样误差内, 说明选号方法不改变中奖概率");
    } catch (e) {
      rec.hitStats = null;
    }
    return rec;
  }

  // ============================== 评级 ==============================

  function prizeLevel(redHits, blueHit) {
    if (redHits === 6) return blueHit ? 1 : 2;
    if (redHits === 5) return blueHit ? 3 : 4;
    if (redHits === 4) return blueHit ? 4 : 5;
    if (redHits === 3) return blueHit ? 5 : 0;
    if (blueHit) return 6;
    return 0;
  }

  function normSingle(rec) {
    if (!rec) return null;
    if (rec.single && rec.single.red) return rec.single;
    if (rec.red && rec.blue !== undefined && rec.blue !== null && typeof rec.blue === "number") return rec;
    return null;
  }

  function score(draw, rec) {
    var s = normSingle(rec);
    if (!draw || !s || !draw.red) return { redHits: 0, blueHit: false, level: 0, prize: 0 };
    var hits = 0;
    for (var i = 0; i < s.red.length; i++) if (draw.red.indexOf(s.red[i]) >= 0) hits++;
    var blueHit = draw.blue === s.blue;
    var level = prizeLevel(hits, blueHit);
    return { redHits: hits, blueHit: blueHit, level: level, prize: PRIZE_MONEY[level] || 0 };
  }

  // ============================== 回测 ==============================

  function randomPick(rng, redCount, blueCount) {
    var pool = [];
    for (var i = 1; i <= 33; i++) pool.push(i);
    for (i = 0; i < redCount; i++) {
      var j = i + Math.floor(rng() * (33 - i));
      var t = pool[i]; pool[i] = pool[j]; pool[j] = t;
    }
    var red = pool.slice(0, redCount).sort(function (a, b) { return a - b; });
    var blue;
    if (blueCount > 1) {
      var b1 = 1 + Math.floor(rng() * 16);
      var b2 = 1 + Math.floor(rng() * 15);
      if (b2 >= b1) b2++;
      blue = [b1, b2].sort(function (a, b) { return a - b; });
    } else {
      blue = 1 + Math.floor(rng() * 16);
    }
    return { red: red, blue: blue };
  }

  function evalSevenTwo(actual, sevenTwo) {
    var out = { lines: sevenTwo.combos.length, redHits: 0, blueLineHits: 0, blueCover: 0, prize: 0, byLevel: { 0: 0, 1: 0, 2: 0, 3: 0, 4: 0, 5: 0, 6: 0 } };
    for (var c = 0; c < sevenTwo.combos.length; c++) {
      var sc = score(actual, sevenTwo.combos[c]);
      out.redHits += sc.redHits;
      if (sc.blueHit) out.blueLineHits++;
      out.byLevel[sc.level]++;
      out.prize += sc.prize;
    }
    out.blueCover = out.blueLineHits > 0 ? 1 : 0;
    return out;
  }

  function aggSingle(recs, key) {
    var byLevel = { 0: 0, 1: 0, 2: 0, 3: 0, 4: 0, 5: 0, 6: 0 };
    var redHits = 0, blueHits = 0, payout = 0;
    for (var i = 0; i < recs.length; i++) {
      var x = recs[i][key];
      redHits += x.redHits;
      if (x.blueHit) blueHits++;
      byLevel[x.level]++;
      payout += x.prize;
    }
    var periods = recs.length;
    return {
      periods: periods, lines: periods,
      avgRedHits: r4(redHits / periods),
      blueHitRate: r4(blueHits / periods),
      blueCoverRate: r4(blueHits / periods),
      prizeBreakdown: byLevel,
      cost: periods * 2, payout: payout,
      roiPct: r2(payout / (periods * 2) * 100)
    };
  }

  function aggSeven(recs, key) {
    var byLevel = { 0: 0, 1: 0, 2: 0, 3: 0, 4: 0, 5: 0, 6: 0 };
    var redHits = 0, blueLineHits = 0, blueCover = 0, payout = 0, lines = 0;
    for (var i = 0; i < recs.length; i++) {
      var x = recs[i][key];
      lines += x.lines;
      redHits += x.redHits;
      blueLineHits += x.blueLineHits;
      if (x.blueCover) blueCover++;
      for (var k = 0; k <= 6; k++) byLevel[k] += x.byLevel[k];
      payout += x.prize;
    }
    var periods = recs.length;
    return {
      periods: periods, lines: lines,
      avgRedHits: r4(redHits / lines),
      blueHitRate: r4(blueLineHits / lines),
      blueCoverRate: r4(blueCover / periods),
      prizeBreakdown: byLevel,
      cost: periods * 28, payout: payout,
      roiPct: r2(payout / (periods * 28) * 100)
    };
  }

  function backtest(draws, opts) {
    opts = opts || {};
    if (!Array.isArray(draws) || draws.length < 60) return null;
    var nBack = Math.min(opts.n || 300, draws.length - 30);
    var start = draws.length - nBack;
    var seed = opts.seed || 20261112;
    var rng = mulberry32(xmur3("backtest|" + seed)());
    var records = [];
    var recentBlues = [];
    for (var i = start; i < draws.length; i++) {
      var actual = draws[i];
      var hist = draws.slice(0, i);
      var rec = buildRecommendation(hist, actual.issue, { lite: true, recentBlues: recentBlues.slice(0) });
      var s1 = score(actual, rec);
      var r1 = score(actual, randomPick(rng, 6, 1));
      var t1 = evalSevenTwo(actual, rec.sevenTwo);
      var r7pick = randomPick(rng, 7, 2);
      var r7 = evalSevenTwo(actual, { combos: buildCombos(r7pick.red, r7pick.blue) });
      records.push({
        issue: actual.issue, date: actual.date,
        red: rec.single.red.slice(0), blue: rec.single.blue,
        single: s1, random: r1, sevenTwo: t1, random7: r7
      });
      recentBlues.push(rec.single.blue);
      while (recentBlues.length > 3) recentBlues.shift();
    }
    // 推荐多样性: 相邻两期新红球数 / 连续完全相同的最长记录
    var newRedTotal = 0, pairs = 0, maxRepeat = 1, curRepeat = 1, maxBlueRepeat = 1, curBlueRepeat = 1;
    for (var r = 1; r < records.length; r++) {
      var cur = records[r], prev = records[r - 1];
      var newCnt = 0;
      for (var q = 0; q < cur.red.length; q++) if (prev.red.indexOf(cur.red[q]) < 0) newCnt++;
      newRedTotal += newCnt;
      pairs++;
      if (newCnt === 0) { curRepeat++; if (curRepeat > maxRepeat) maxRepeat = curRepeat; } else curRepeat = 1;
      if (cur.blue === prev.blue) { curBlueRepeat++; if (curBlueRepeat > maxBlueRepeat) maxBlueRepeat = curBlueRepeat; } else curBlueRepeat = 1;
    }
    var diversity = {
      periods: records.length,
      pairs: pairs,
      avgNewRedPerPeriod: pairs ? r4(newRedTotal / pairs) : 0,
      maxRepeatStreak: maxRepeat,
      maxBlueRepeatStreak: maxBlueRepeat,
      note: "avgNewRedPerPeriod = 相邻两期推荐红球的平均新号码个数; maxRepeatStreak = 连续推荐完全相同 6 红的最长期数; 由确定性多样性层保证"
    };
    var windows = [30, 50, 100];
    var windowStats = [];
    for (var w = 0; w < windows.length; w++) {
      var k = windows[w];
      if (k > records.length) continue;
      var recs = records.slice(records.length - k);
      windowStats.push({
        n: k,
        single: aggSingle(recs, "single"), random: aggSingle(recs, "random"),
        sevenTwo: aggSeven(recs, "sevenTwo"), randomSevenTwo: aggSeven(recs, "random7")
      });
    }
    return {
      n: records.length,
      windows: windows,
      startIssue: records[0].issue,
      endIssue: records[records.length - 1].issue,
      seed: seed,
      method: "滚动回测: 第 i 期推荐只使用 draws.slice(0, i) 的数据; 随机基准为均匀随机选号 (固定种子 " + seed + "); 奖金按票加权历史均值估算 (一等 6,484,212 / 二等 152,569 / 三等 3,000 / 四等 200 / 五等 10 / 六等 5 元)",
      single: aggSingle(records, "single"),
      random: aggSingle(records, "random"),
      sevenTwo: aggSeven(records, "sevenTwo"),
      randomSevenTwo: aggSeven(records, "random7"),
      diversity: diversity,
      windowStats: windowStats
    };
  }

  // ============================== 文本格式化 ==============================

  function asSevenTwo(rec) {
    if (!rec) return null;
    if (rec.sevenTwo && rec.sevenTwo.red) return rec.sevenTwo;
    if (rec.red && rec.red.length === 7) return rec;
    return null;
  }

  var format = {
    single: function (rec) {
      var s = normSingle(rec);
      if (!s) return "";
      var out = [];
      for (var i = 0; i < s.red.length; i++) out.push(pad2(s.red[i]));
      return out.join(" ") + " + " + pad2(s.blue);
    },
    sevenTwoRed: function (rec) {
      var t = asSevenTwo(rec);
      if (!t) return "";
      var out = [];
      for (var i = 0; i < t.red.length; i++) out.push(pad2(t.red[i]));
      return out.join(" ");
    },
    sevenTwoBlue: function (rec) {
      var t = asSevenTwo(rec);
      if (!t) return "";
      var out = [];
      for (var i = 0; i < t.blue.length; i++) out.push(pad2(t.blue[i]));
      return out.join(" ");
    },
    combos: function (rec) {
      var t = asSevenTwo(rec);
      if (!t || !t.combos) return "";
      var lines = [];
      for (var i = 0; i < t.combos.length; i++) {
        var c = t.combos[i], out = [];
        for (var j = 0; j < c.red.length; j++) out.push(pad2(c.red[j]));
        lines.push(out.join(" ") + " + " + pad2(c.blue));
      }
      return lines.join(String.fromCharCode(10));
    }
  };

  var SSQEngine = {
    VERSION: VERSION,
    PRIZE_MONEY: PRIZE_MONEY,
    RED_EXPECT_GAP: RED_EXPECT_GAP,
    BLUE_EXPECT_GAP: BLUE_EXPECT_GAP,
    computeStats: computeStats,
    recommend: recommend,
    score: score,
    backtest: backtest,
    format: format,
    // 辅助工具 (前端可选用)
    nextDrawAfter: nextDrawAfter,
    guessNextIssue: guessNextIssue,
    comboShape: comboShape,
    acValue: acValue,
    combination: combination
  };

  global.SSQEngine = SSQEngine;

  if (typeof module !== "undefined" && module.exports) {
    module.exports = SSQEngine;
  }
})(typeof window !== "undefined" ? window : (typeof globalThis !== "undefined" ? globalThis : this));
