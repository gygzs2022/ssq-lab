/*!
 * 双色球数据研究站 · 前端应用 (assets/app.js)
 * 纯原生 JavaScript，无第三方依赖，可直接用 file:// 打开。
 *
 * 数据契约 (见 CONTRACT.md):
 *   window.__SSQ_DATA__  —— 开奖数据 (Lead 维护)
 *   window.SSQEngine      —— 计算引擎 (分析员维护, 可能缺失/晚到, 必须容错)
 *   window.__JL__         —— 吉林专区 (吉林研究员维护, 可能缺失)
 *   window.__PERIODS__    —— 每期分析归档 (分析员维护, 可能缺失)
 *
 * 结构: 工具函数 → 数据访问 → 本地统计(保底) → 推荐/命中回放 → 概率模型
 *       → SVG 图表 → 各区块渲染 → 交互(复制/主题/刷新) → 初始化
 */
(function () {
  'use strict';

  var WEEK_CN = ['日', '一', '二', '三', '四', '五', '六'];
  var DRAW_WEEKDAYS = [0, 2, 4];   // 周日 / 周二 / 周四
  var DRAW_HOUR = 21;
  var DRAW_MINUTE = 15;
  var THEME_KEY = 'ssq-theme';
  var NL = String.fromCharCode(10);
  var TOTAL_COMBOS = 17721088;     // C(33,6) × 16 = 17,721,088
  var RED_TOTAL = 33;
  var BLUE_TOTAL = 16;

  // ================================================================
  // 一、基础工具
  // ================================================================
  function $(id) { return document.getElementById(id); }

  /** HTML 转义，所有来自数据文件的文本都要经过它 */
  function esc(s) {
    if (s === null || s === undefined) return '';
    return String(s).replace(/[&<>"']/g, function (c) {
      if (c === '&') return '&amp;';
      if (c === '<') return '&lt;';
      if (c === '>') return '&gt;';
      if (c === '"') return '&quot;';
      return '&#39;';
    });
  }

  function pad2(n) { return n < 10 ? '0' + n : '' + n; }
  function pad3(n) { return n < 10 ? '00' + n : (n < 100 ? '0' + n : '' + n); }
  function isNum(v) { return typeof v === 'number' && isFinite(v); }

  /** 千分位整数 */
  function fmtInt(v) {
    if (!isNum(v)) return '—';
    var neg = v < 0;
    var s = String(Math.round(Math.abs(v)));
    var out = '';
    var c = 0;
    for (var i = s.length - 1; i >= 0; i--) {
      out = s.charAt(i) + out;
      c++;
      if (c % 3 === 0 && i > 0) out = ',' + out;
    }
    return (neg ? '-' : '') + out;
  }

  /** 金额（元）→ 亿 / 万 / 元 */
  function fmtMoney(v) {
    if (!isNum(v)) return '—';
    if (Math.abs(v) >= 1e8) return (v / 1e8).toFixed(2) + ' 亿元';
    if (Math.abs(v) >= 1e4) return (v / 1e4).toFixed(1) + ' 万元';
    return fmtInt(v) + ' 元';
  }

  /** 单注奖金（元）→ 万元 */
  function fmtWan(v) {
    if (!isNum(v) || v <= 0) return '—';
    if (v >= 1e4) return (v / 1e4).toFixed(1) + ' 万元';
    return fmtInt(v) + ' 元';
  }

  /** 派奖金额：避免出现 2000.0 万元 这类多余小数 */
  function fmtPromoMoney(v) {
    if (!isNum(v)) return '—';
    if (Math.abs(v) >= 1e8) {
      var y = (v / 1e8).toFixed(2);
      if (y.slice(-1) === '0') y = y.slice(0, -1);
      return y + ' 亿元';
    }
    if (Math.abs(v) >= 1e4) {
      var w = (v / 1e4).toFixed(1);
      if (w.slice(-2) === '.0') w = w.slice(0, -2);
      return w + ' 万元';
    }
    return fmtInt(v) + ' 元';
  }

  /** 百分比，按量级自动取小数位 */
  function fmtPct(p, digits) {
    if (!isNum(p)) return '—';
    if (typeof digits === 'number') return p.toFixed(digits) + '%';
    if (p === 0) return '0%';
    var d = Math.ceil(-Math.log10(Math.abs(p))) + 2;
    if (d < 2) d = 2;
    if (d > 8) d = 8;
    return p.toFixed(d) + '%';
  }

  function sumOf(arr) {
    var s = 0;
    for (var i = 0; i < arr.length; i++) s += arr[i];
    return s;
  }
  function meanOf(arr) {
    if (!arr.length) return 0;
    return sumOf(arr) / arr.length;
  }
  function sdOf(arr) {
    if (arr.length < 2) return 0;
    var m = meanOf(arr);
    var s = 0;
    for (var i = 0; i < arr.length; i++) { var d = arr[i] - m; s += d * d; }
    return Math.sqrt(s / (arr.length - 1));
  }
  function percentile(sorted, p) {
    if (!sorted.length) return 0;
    var idx = (sorted.length - 1) * p;
    var lo = Math.floor(idx), hi = Math.ceil(idx);
    if (lo === hi) return sorted[lo];
    return sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo);
  }
  function avgPositive(arr) {
    var s = 0, n = 0;
    for (var i = 0; i < arr.length; i++) if (isNum(arr[i]) && arr[i] > 0) { s += arr[i]; n++; }
    return n ? s / n : 0;
  }
  function countIntersect(a, b) {
    var set = {}, i, hits = 0;
    for (i = 0; i < b.length; i++) set[b[i]] = 1;
    for (i = 0; i < a.length; i++) if (set[a[i]]) hits++;
    return hits;
  }
  function hashStr(s) {
    var h = 5381;
    s = String(s);
    for (var i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) & 0x7fffffff;
    return h;
  }
  function uniqueNumbers(arr) {
    var seen = {}, out = [];
    for (var i = 0; i < arr.length; i++) {
      if (!seen[arr[i]]) { seen[arr[i]] = 1; out.push(arr[i]); }
    }
    return out;
  }
  function validRed(arr, len) {
    return Array.isArray(arr) && arr.length === len && uniqueNumbers(arr).length === len;
  }

  // ---------- 日期 ----------
  function parseDay(str) {
    var p = String(str || '').split('-');
    return new Date(parseInt(p[0], 10), parseInt(p[1], 10) - 1, parseInt(p[2], 10));
  }
  function dayCn(str) {
    var d = parseDay(str);
    return isNaN(d.getTime()) ? '' : '周' + WEEK_CN[d.getDay()];
  }
  function fmtDateTime(iso) {
    if (!iso) return '—';
    var d = new Date(iso);
    if (isNaN(d.getTime())) return String(iso);
    return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) +
      ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes());
  }
  function fmtClock(d) { return pad2(d.getHours()) + ':' + pad2(d.getMinutes()); }
  function shortDay(d) {
    return pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) + ' 周' + WEEK_CN[d.getDay()];
  }
  function fullDay(d) {
    return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) +
      ' 周' + WEEK_CN[d.getDay()] + ' ' + fmtClock(d);
  }

  /** 最近一个「周二/周四/周日 21:15」开奖时刻（严格大于 now） */
  function nextDrawAt(now) {
    now = now || new Date();
    for (var add = 0; add < 10; add++) {
      var cand = new Date(now.getFullYear(), now.getMonth(), now.getDate() + add, DRAW_HOUR, DRAW_MINUTE, 0, 0);
      if (DRAW_WEEKDAYS.indexOf(cand.getDay()) === -1) continue;
      if (cand.getTime() > now.getTime()) return cand;
    }
    return null;
  }

  /** 期号推算：以最新期号为基准递增，跨年重置为 001 */
  function nextIssueAfter(latestIssue, targetDate) {
    var y = String(targetDate.getFullYear());
    if (!latestIssue || String(latestIssue).length !== 7) return y + '001';
    if (String(latestIssue).slice(0, 4) !== y) return y + '001';
    return y + pad3(parseInt(String(latestIssue).slice(4), 10) + 1);
  }

  /** 未来 n 期开奖日历 */
  function nextDraws(count, latestIssue, now) {
    var out = [];
    var cursor = new Date((now || new Date()).getTime());
    var issue = latestIssue || '';
    for (var i = 0; i < count; i++) {
      var t = nextDrawAt(cursor);
      if (!t) break;
      issue = nextIssueAfter(issue, t);
      out.push({ at: t, issue: issue });
      cursor = new Date(t.getTime() + 60000);
    }
    return out;
  }

  // ================================================================
  // 二、数据访问
  // ================================================================
  function getRaw() {
    var d = window.__SSQ_DATA__;
    if (!d || !Array.isArray(d.draws) || !d.draws.length) return null;
    return d;
  }
  function getDraws() {
    var d = getRaw();
    return d ? d.draws : [];
  }
  function getEngine() {
    var e = window.SSQEngine;
    return (e && typeof e === 'object') ? e : null;
  }
  function findPrize(draw, lvl) {
    if (!draw || !Array.isArray(draw.prizes)) return null;
    for (var i = 0; i < draw.prizes.length; i++) {
      if (draw.prizes[i] && Number(draw.prizes[i].lvl) === lvl) return draw.prizes[i];
    }
    return null;
  }
  function prizeMoney(draw, lvl) {
    var p = findPrize(draw, lvl);
    var m = p ? Number(p.money) : 0;
    return isNum(m) && m > 0 ? m : 0;
  }
  function prizeWins(draw, lvl) {
    var p = findPrize(draw, lvl);
    var w = p ? Number(p.wins) : 0;
    return isNum(w) ? w : 0;
  }

  // ================================================================
  // 三、本地统计（不依赖引擎的保底统计）
  // ================================================================
  function emptyFreq(total) {
    var out = [];
    for (var i = 1; i <= total; i++) {
      out.push({ n: i, all: 0, rate: 0, last30: 0, last50: 0, last100: 0, omission: 0, maxOmission: 0, avgGap: 0 });
    }
    return out;
  }

  /**
   * 基于全部开奖计算频次 / 遗漏 / 和值 / 跨度 / 结构分布 / 年度趋势。
   * 约 130 行原生实现，引擎缺失时页面依旧有完整统计。
   */
  function computeLocalStats(list) {
    list = Array.isArray(list) ? list : [];
    var n = list.length;
    var red = emptyFreq(RED_TOTAL);
    var blue = emptyFreq(BLUE_TOTAL);
    var redSeen = [], blueSeen = [], i, k;
    for (i = 0; i <= RED_TOTAL; i++) redSeen.push(-1);
    for (i = 0; i <= BLUE_TOTAL; i++) blueSeen.push(-1);

    var sums = [], spans = [];
    var oddEven = {}, bigSmall = {}, zonesMap = {};
    var yearMap = {}, jackpot = [];
    var salesArr = [], poolArr = [];
    var annual = {};

    for (i = 0; i < n; i++) {
      var d = list[i];
      var rs = Array.isArray(d.red) ? d.red : [];
      var s = 0, mn = 99, mx = -1, odd = 0, big = 0;
      var z1 = 0, z2 = 0, z3 = 0;

      for (k = 0; k < rs.length; k++) {
        var num = Number(rs[k]);
        if (!(num >= 1 && num <= RED_TOTAL)) continue;
        var rf = red[num - 1];
        rf.all++;
        if (i >= n - 30) rf.last30++;
        if (i >= n - 50) rf.last50++;
        if (i >= n - 100) rf.last100++;
        var prev = redSeen[num];
        var gap = prev >= 0 ? (i - prev - 1) : i;
        if (gap > rf.maxOmission) rf.maxOmission = gap;
        redSeen[num] = i;

        s += num;
        if (num < mn) mn = num;
        if (num > mx) mx = num;
        if (num % 2 === 1) odd++;
        if (num >= 17) big++;
        if (num <= 11) z1++;
        else if (num <= 22) z2++;
        else z3++;
      }
      sums.push(s);
      var span = mx - mn;
      spans.push(span);
      oddEven[odd + ':' + (6 - odd)] = (oddEven[odd + ':' + (6 - odd)] || 0) + 1;
      bigSmall[big + ':' + (6 - big)] = (bigSmall[big + ':' + (6 - big)] || 0) + 1;
      var zoneKey = z1 + ':' + z2 + ':' + z3;
      zonesMap[zoneKey] = (zonesMap[zoneKey] || 0) + 1;

      var bn = Number(d.blue);
      if (bn >= 1 && bn <= BLUE_TOTAL) {
        var bf = blue[bn - 1];
        bf.all++;
        if (i >= n - 30) bf.last30++;
        if (i >= n - 50) bf.last50++;
        if (i >= n - 100) bf.last100++;
        var bprev = blueSeen[bn];
        var bgap = bprev >= 0 ? (i - bprev - 1) : i;
        if (bgap > bf.maxOmission) bf.maxOmission = bgap;
        blueSeen[bn] = i;
      }
      if (isNum(d.sales) && d.sales > 0) salesArr.push(d.sales);
      if (isNum(d.pool) && d.pool > 0) poolArr.push(d.pool);

      var w1 = prizeWins(d, 1);
      if (w1 > 0 && prizeMoney(d, 1) > 0) {
        jackpot.push({ issue: d.issue, date: d.date, wins: w1, money: prizeMoney(d, 1) });
      }

      var y = String(d.issue || '').slice(0, 4);
      if (!yearMap[y]) yearMap[y] = { year: y, n: 0, sum: 0, blue: 0, jackpotWins: 0 };
      yearMap[y].n++;
      yearMap[y].sum += s;
      yearMap[y].blue += bn;
      yearMap[y].jackpotWins += w1;
    }

    // 收尾：当前遗漏 / 平均间隔 / 出现率
    for (i = 0; i < RED_TOTAL; i++) {
      var f = red[i];
      var last = redSeen[i + 1];
      f.omission = last >= 0 ? (n - 1 - last) : n;
      if (f.omission > f.maxOmission) f.maxOmission = f.omission;
      f.avgGap = f.all > 0 ? (n - f.all) / f.all : n;
      f.rate = n ? f.all / n : 0;
    }
    for (i = 0; i < BLUE_TOTAL; i++) {
      var fb = blue[i];
      var lastB = blueSeen[i + 1];
      fb.omission = lastB >= 0 ? (n - 1 - lastB) : n;
      if (fb.omission > fb.maxOmission) fb.maxOmission = fb.omission;
      fb.avgGap = fb.all > 0 ? (n - fb.all) / fb.all : n;
      fb.rate = n ? fb.all / n : 0;
    }

    var sortedSums = sums.slice().sort(function (a, b) { return a - b; });
    var sortedSpans = spans.slice().sort(function (a, b) { return a - b; });
    var yearly = [];
    for (var yk in yearMap) {
      if (!Object.prototype.hasOwnProperty.call(yearMap, yk)) continue;
      var yy = yearMap[yk];
      yearly.push({ year: yy.year, n: yy.n, avgSum: yy.n ? yy.sum / yy.n : 0, avgBlue: yy.n ? yy.blue / yy.n : 0, jackpotWins: yy.jackpotWins });
    }
    yearly.sort(function (a, b) { return a.year < b.year ? -1 : a.year > b.year ? 1 : 0; });

    var sumMean = meanOf(sums);
    var sumP16 = percentile(sortedSums, 0.16);
    var sumP84 = percentile(sortedSums, 0.84);

    return {
      count: n,
      firstIssue: n ? list[0].issue : '',
      lastIssue: n ? list[n - 1].issue : '',
      firstDate: n ? list[0].date : '',
      lastDate: n ? list[n - 1].date : '',
      lastDraw: n ? list[n - 1] : null,
      prevDraw: n > 1 ? list[n - 2] : null,
      redFreq: red,
      blueFreq: blue,
      sums: sums,
      sumMean: sumMean,
      sumSd: sdOf(sums),
      sumMin: sortedSums.length ? sortedSums[0] : 0,
      sumMax: sortedSums.length ? sortedSums[sortedSums.length - 1] : 0,
      sumP16: sumP16,
      sumP84: sumP84,
      sumHist: sumHistogram(sums),
      spanMean: meanOf(spans),
      spanMin: sortedSpans.length ? sortedSpans[0] : 0,
      spanMax: sortedSpans.length ? sortedSpans[sortedSpans.length - 1] : 0,
      spanHist: spanHistogram(spans),
      oddEven: patternList(oddEven, n, ['0:6', '1:5', '2:4', '3:3', '4:2', '5:1', '6:0']),
      bigSmall: patternList(bigSmall, n, ['0:6', '1:5', '2:4', '3:3', '4:2', '5:1', '6:0']),
      zones: topPatterns(zonesMap, n, 8),
      yearly: yearly,
      jackpot: jackpot,
      sales: { avg: meanOf(salesArr), latest: n && isNum(list[n - 1].sales) ? list[n - 1].sales : 0, count: salesArr.length },
      pool: { latest: n && isNum(list[n - 1].pool) ? list[n - 1].pool : 0, avg: meanOf(poolArr), max: poolArr.length ? Math.max.apply(null, poolArr) : 0 },
      expectedRed: n * 6 / RED_TOTAL
    };
  }

  function sumHistogram(sums) {
    var out = [], from;
    for (from = 20; from <= 180; from += 10) {
      out.push({ from: from, to: from + 9, label: from + '-' + (from + 9), n: 0 });
    }
    for (var i = 0; i < sums.length; i++) {
      var idx = Math.floor((sums[i] - 20) / 10);
      if (idx < 0) idx = 0;
      if (idx >= out.length) idx = out.length - 1;
      out[idx].n++;
    }
    return out;
  }

  function spanHistogram(spans) {
    // 跨度 5—32，用 6 宽分桶，保证窄卡片里的刻度不拥挤
    var out = [], from;
    for (from = 0; from <= 24; from += 6) {
      out.push({ from: from, to: from + 5, label: from + '-' + (from + 5), n: 0 });
    }
    out.push({ from: 30, to: 40, label: '30+', n: 0 });
    for (var i = 0; i < spans.length; i++) {
      var idx = spans[i] >= 30 ? out.length - 1 : Math.floor(spans[i] / 6);
      if (idx < 0) idx = 0;
      if (idx >= out.length) idx = out.length - 1;
      out[idx].n++;
    }
    return out;
  }

  function patternList(countMap, total, order) {
    var out = [];
    for (var i = 0; i < order.length; i++) {
      var p = order[i];
      var c = countMap[p] || 0;
      out.push({ pattern: p, n: c, rate: total ? c / total : 0 });
    }
    return out;
  }

  function topPatterns(map, total, limit) {
    var arr = [];
    for (var k in map) {
      if (!Object.prototype.hasOwnProperty.call(map, k)) continue;
      arr.push({ pattern: k, n: map[k], rate: total ? map[k] / total : 0 });
    }
    arr.sort(function (a, b) { return b.n - a.n; });
    return arr.slice(0, limit);
  }

  // ================================================================
  // 四、推荐（引擎优先，缺失时用本地确定性评分兜底）
  // ================================================================
  function redScore(f, stats) {
    var rel = stats.count ? (f.all / stats.count) / (6 / RED_TOTAL) : 1;
    var om = f.avgGap ? f.omission / f.avgGap : 1;
    return 0.62 * rel + 0.38 * Math.min(2, om);
  }
  function blueScore(f, stats) {
    var rel = stats.count ? (f.all / stats.count) / (1 / BLUE_TOTAL) : 1;
    var om = f.avgGap ? f.omission / f.avgGap : 1;
    return 0.55 * rel + 0.45 * Math.min(2, om);
  }

  function pickReds(stats, count, seed) {
    var order = stats.redFreq.slice().map(function (f) {
      return { n: f.n, score: redScore(f, stats) + (hashStr(seed + ':' + f.n) % 97) / 97 * 0.05 };
    });
    order.sort(function (a, b) {
      if (b.score !== a.score) return b.score - a.score;
      return a.n - b.n;
    });
    var lo = Math.floor(stats.sumP16), hi = Math.ceil(stats.sumP84);
    if (count === 7) { lo += 14; hi += 18; }
    var best = null;
    for (var start = 0; start + count <= order.length; start++) {
      var pick = [];
      for (var i = 0; i < count; i++) pick.push(order[start + i].n);
      pick.sort(function (a, b) { return a - b; });
      if (validCombo(pick, count, lo, hi)) return pick;
      if (!best) best = pick;
    }
    return best || [];
  }

  function validCombo(nums, count, sumLo, sumHi) {
    if (uniqueNumbers(nums).length !== count) return false;
    var s = 0, odd = 0, z1 = 0, z2 = 0, z3 = 0;
    var maxZone = count === 7 ? 4 : 3;
    for (var i = 0; i < nums.length; i++) {
      var v = nums[i];
      s += v;
      if (v % 2 === 1) odd++;
      if (v <= 11) z1++;
      else if (v <= 22) z2++;
      else z3++;
    }
    if (s < sumLo || s > sumHi) return false;
    if (odd < 2 || odd > count - 2) return false;
    if (z1 > maxZone || z2 > maxZone || z3 > maxZone) return false;
    var span = Math.max.apply(null, nums) - Math.min.apply(null, nums);
    if (span < 18) return false;
    return true;
  }

  function pickBlues(stats, count, seed) {
    var order = stats.blueFreq.slice().map(function (f) {
      return { n: f.n, score: blueScore(f, stats) + (hashStr(seed + ':b:' + f.n) % 89) / 89 * 0.04 };
    });
    order.sort(function (a, b) {
      if (b.score !== a.score) return b.score - a.score;
      return a.n - b.n;
    });
    var out = [];
    for (var i = 0; i < order.length && out.length < count; i++) out.push(order[i].n);
    out.sort(function (a, b) { return a - b; });
    return out;
  }

  function makeCombos(reds, blues) {
    var combos = [];
    for (var i = 0; i < reds.length; i++) {
      for (var j = 0; j < blues.length; j++) {
        var six = reds.slice(0, i).concat(reds.slice(i + 1));
        combos.push({ red: six.slice().sort(function (a, b) { return a - b; }), blue: blues[j] });
      }
    }
    return combos;
  }

  /** 本地确定性推荐：同一 (stats, targetIssue) 必得同一结果 */
  function localRecommend(stats, targetIssue) {
    var seed = targetIssue + '|' + stats.lastIssue + '|' + stats.count;
    var reds6 = pickReds(stats, 6, seed);
    var reds7 = pickReds(stats, 7, seed + '#7');
    var blue1 = pickBlues(stats, 1, seed);
    var blues2 = pickBlues(stats, 2, seed + '#2');
    var odd = 0, z1 = 0, z2 = 0, z3 = 0, s = 0;
    for (var i = 0; i < reds6.length; i++) {
      s += reds6[i];
      if (reds6[i] % 2 === 1) odd++;
      if (reds6[i] <= 11) z1++;
      else if (reds6[i] <= 22) z2++;
      else z3++;
    }
    var span = reds6.length ? Math.max.apply(null, reds6) - Math.min.apply(null, reds6) : 0;
    var topRed = stats.redFreq.slice().sort(function (a, b) { return b.all - a.all; })[0];
    var coldRed = stats.redFreq.slice().sort(function (a, b) { return b.omission - a.omission; })[0];
    var rationale = [
      '红球评分 = 全量频次 0.62 + 遗漏/平均间隔 0.38，取满足和值、奇偶、三区、跨度约束的确定性组合。',
      '近 50 期最活跃红球为 ' + pad2(topRed.n) + ' 号（' + stats.redFreq[topRed.n - 1].last50 + ' 次）；当前遗漏最大为 ' + pad2(coldRed.n) + ' 号（' + coldRed.omission + ' 期）。',
      '和值锁定在 68% 区间 ' + Math.floor(stats.sumP16) + '—' + Math.ceil(stats.sumP84) + '，本组和值 ' + s + '；奇偶 ' + odd + ':' + (6 - odd) + '；三区 ' + z1 + ':' + z2 + ':' + z3 + '。'
    ];
    var rationale7 = [
      '在 6 红评分基础上增加第 7 个红球，覆盖 7 种 6 红组合，容错 +1 个红球。',
      '红球和值放宽到 ' + (Math.floor(stats.sumP16) + 14) + '—' + (Math.ceil(stats.sumP84) + 18) + '，仍避开极端形态。',
      '蓝球取频率与遗漏综合分最高的 2 个，组成 7×2=14 注，投入 28 元。'
    ];
    var single = {
      red: reds6, blue: blue1[0] || 1, cost: 2,
      score: 0,
      rationale: rationale
    };
    var sevenTwo = {
      red: reds7, blue: blues2, cost: 28, bets: 14,
      rationale: rationale7,
      combos: makeCombos(reds7, blues2)
    };
    return {
      targetIssue: targetIssue,
      baseIssue: stats.lastIssue,
      source: 'local',
      single: single,
      sevenTwo: sevenTwo,
      filters: {
        sumRange: [Math.floor(stats.sumP16), Math.ceil(stats.sumP84)],
        spanRange: [18, 32],
        oddEven: odd + ':' + (6 - odd),
        zone: z1 + ':' + z2 + ':' + z3,
        ac: '未使用（本地兜底）'
      },
      hitStats: null,
      disclaimer: '本地保底评分生成的参考号码，仅供研究娱乐。'
    };
  }

  function normalizeCombos(rec) {
    if (!rec || !rec.sevenTwo) return [];
    var seven = rec.sevenTwo;
    if (Array.isArray(seven.combos) && seven.combos.length && seven.combos[0] && Array.isArray(seven.combos[0].red)) {
      return seven.combos;
    }
    var reds = Array.isArray(seven.red) ? seven.red : [];
    var blues = Array.isArray(seven.blue) ? seven.blue : [];
    if (reds.length === 7 && blues.length === 2) return makeCombos(reds, blues);
    return [];
  }

  function validRecommend(rec) {
    if (!rec || !rec.single) return false;
    if (!validRed(rec.single.red, 6)) return false;
    if (!(Number(rec.single.blue) >= 1 && Number(rec.single.blue) <= BLUE_TOTAL)) return false;
    if (!rec.sevenTwo || !validRed(rec.sevenTwo.red, 7)) return false;
    if (!Array.isArray(rec.sevenTwo.blue) || rec.sevenTwo.blue.length !== 2) return false;
    return true;
  }

  // ================================================================
  // 五补、模式扩展：引擎模式 + 用户规则 v1 / v2（docs/CONTRACT-MODES.md）
  // 号码来源优先级：__PERIODS__ 归档 modes → 对应引擎重算 → 本地兼容实现兜底
  // 保证「发布号 = 展示号 = 结算号」：归档里有该期该模式号码时一律以归档为准。
  // ================================================================
  var MODE_ORDER = ['engine', 'user-v1', 'user-v2'];
  var MODE_META = {
    'engine': {
      title: '引擎模式',
      short: '引擎',
      desc: '现有统计引擎：融合全量频次、近 30/50/100 期热度、遗漏、和值/跨度/奇偶/三区/AC 过滤，并加入确定性多样性层，保证相邻期推荐不过度重复。'
    },
    'user-v1': {
      title: '用户规则 v1',
      short: '规则 v1',
      desc: '严格按用户原始 4 条规则：R1 形态 ≠ 上期；R2 恰好 1 个重号；R3 加入近 100 期未出号（历史上从不触发）；R4 必含近 100 期最热号；蓝球按冷蓝回补。'
    },
    'user-v2': {
      title: '用户规则 v2',
      short: '规则 v2',
      desc: '改进版：R1 额外要求奇偶比 ∈ {2:4,3:3,4:2} 且三区都非 0；R3 改为「必须含刚好 1 个遗漏 ≥15 期的红球」；R4 保留必含最热号；蓝球取冷蓝 + 全量最热。'
    }
  };
  var MODE_SOURCE_LABEL = {
    'archive': '已发布归档',
    'engine': '引擎重算',
    'rule-engine': '规则引擎',
    'local-rules': '本地规则兼容实现',
    'local': '本地保底'
  };
  var RULES_META = {
    'user-v1': [
      { id: 'R1', title: '形态 ≠ 上期', text: '奇偶比与区间比都不同于上期开奖（区间 1-11 / 12-22 / 23-33）' },
      { id: 'R2', title: '恰好 1 个重号', text: '6 个红球中恰好 1 个是上期出现过的' },
      { id: 'R3', title: '冷号（近 100 期未出）', text: '近 100 期未出现过的红球，加入 1 个' },
      { id: 'R4', title: '必含近 100 期最热号', text: '近 100 期出现次数最多的 1 个红球必须在结果中' }
    ],
    'user-v2': [
      { id: 'R1', title: '形态约束（改进）', text: '≠ 上期；奇偶比 ∈ {2:4, 3:3, 4:2}，三区区间比均非 0' },
      { id: 'R2', title: '恰好 1 个重号', text: '6 个红球中恰好 1 个是上期出现过的' },
      { id: 'R3', title: '冷号（遗漏 ≥15 期）', text: '必须含刚好 1 个当前遗漏 ≥15 期的红球' },
      { id: 'R4', title: '必含近 100 期最热号', text: '近 100 期出现次数最多的 1 个红球必须在结果中' }
    ]
  };
  var RULE_VARIANTS = ['user-v1', 'user-v2'];

  function modeTitle(mode) { return (MODE_META[mode] && MODE_META[mode].title) || mode; }
  function modeShort(mode) { return (MODE_META[mode] && MODE_META[mode].short) || mode; }
  function modeSourceLabel(src) { return MODE_SOURCE_LABEL[src] || src; }

  // ---- 号码解析（归档里可能是字符串或数组） ----
  function ballsFromTextOrArray(v, max) {
    var out = [];
    if (Array.isArray(v)) {
      for (var i = 0; i < v.length; i++) {
        var n1 = Number(v[i]);
        if (n1 >= 1 && n1 <= max) out.push(n1);
      }
      return out;
    }
    var parts = String(v == null ? '' : v).split(/[^0-9]+/);
    for (var j = 0; j < parts.length; j++) {
      var n2 = Number(parts[j]);
      if (n2 >= 1 && n2 <= max) out.push(n2);
    }
    return out;
  }

  function parseSingleValue(v) {
    if (!v) return null;
    var red = null, blue = null;
    if (typeof v === 'string') {
      var nums = ballsFromTextOrArray(v, 33);
      if (nums.length < 6) return null;
      red = nums.slice(0, 6);
      var after = String(v).split('+')[1];
      var blues = ballsFromTextOrArray(after, 16);
      blue = blues.length ? blues[0] : nums[6];
    } else {
      red = ballsFromTextOrArray(v.red, 33);
      blue = ballsFromTextOrArray(v.blue, 16)[0];
    }
    if (!red || red.length !== 6 || !(blue >= 1 && blue <= 16)) return null;
    return { red: red.slice().sort(function (a, b) { return a - b; }), blue: blue };
  }

  function parseSevenValue(v) {
    if (!v) return null;
    var red = null, blues = null, cost = 28, bets = 14, combos = null;
    if (typeof v === 'string') {
      red = ballsFromTextOrArray(v, 33);
      blues = ballsFromTextOrArray(String(v).split('+')[1], 16);
    } else {
      red = ballsFromTextOrArray(v.red, 33);
      blues = ballsFromTextOrArray(v.blue, 16);
      cost = isNum(v.cost) ? v.cost : 28;
      bets = isNum(v.bets) ? v.bets : 14;
      if (Array.isArray(v.combos) && v.combos.length === 14) combos = v.combos.slice();
    }
    if (!red || red.length !== 7 || !blues || blues.length !== 2) return null;
    red = red.slice().sort(function (a, b) { return a - b; });
    if (!combos) combos = makeCombos(red, blues);
    return { red: red, blue: blues, cost: cost, bets: bets, combos: combos };
  }

  /** 把归档 / 规则引擎返回的 modes[mode] 统一成前端 rec 结构 */
  function normalizeModeRec(raw, mode) {
    if (!raw) return null;
    var single = parseSingleValue(raw.single);
    var seven = parseSevenValue(raw.sevenTwo || raw.seven);
    if (!single || !seven) return null;
    var singleRationale = (raw.single && Array.isArray(raw.single.rationale)) ? raw.single.rationale : (Array.isArray(raw.rationale) ? raw.rationale : []);
    var sevenRationale = (raw.sevenTwo && Array.isArray(raw.sevenTwo.rationale)) ? raw.sevenTwo.rationale : [];
    return {
      mode: mode,
      single: {
        red: single.red,
        blue: single.blue,
        cost: 2,
        text: formatSingle(single.red, single.blue),
        rationale: singleRationale
      },
      sevenTwo: {
        red: seven.red,
        blue: seven.blue,
        cost: seven.cost,
        bets: seven.bets,
        combos: seven.combos,
        text: formatRed(seven.red) + ' + ' + formatRed(seven.blue),
        rationale: sevenRationale
      },
      candidateCount: isNum(raw.candidateCount) ? raw.candidateCount : null,
      rules: Array.isArray(raw.rules) ? raw.rules : null,
      fallback: raw.fallback || raw.fallbackCode || raw.relaxed || (raw.single && raw.single.fallback) || '',
      fallbackReason: raw.fallbackReason || raw.fallbackNote || raw.relaxReason || (raw.single && raw.single.fallbackReason) || '',
      fallbackCounts: raw.fallbackCounts || null,
      filters: raw.filters || null,
      disclaimer: raw.disclaimer || ''
    };
  }

  function findPeriodItem(issue) {
    try {
      var items = (window.__PERIODS__ && window.__PERIODS__.items) || [];
      for (var i = 0; i < items.length; i++) {
        if (items[i] && String(items[i].issue) === String(issue)) return items[i];
      }
    } catch (e) { /* 归档缺失 */ }
    return null;
  }

  /** 归档中的指定模式号码；engine 模式兼容顶层 single/sevenTwo */
  function archiveModeRec(issue, mode) {
    var it = findPeriodItem(issue);
    if (!it) return null;
    var raw = null;
    if (it.modes && it.modes[mode]) raw = it.modes[mode];
    else if (mode === 'engine') raw = it;
    var rec = normalizeModeRec(raw, mode);
    return (rec && validRecommend(rec)) ? rec : null;
  }

  /** 兼容旧调用：已发布号码（engine 模式） */
  function getPublishedRec(issue, mode) {
    return archiveModeRec(issue, mode || 'engine');
  }

  // ---- 本地规则兼容实现（与 docs/CONTRACT-MODES.md / Lead 校验脚本一致） ----
  function shapeOfRed(red) {
    var odd = 0, z1 = 0, z2 = 0, z3 = 0, sum = 0;
    for (var i = 0; i < red.length; i++) {
      var v = red[i];
      sum += v;
      if (v % 2 === 1) odd++;
      if (v <= 11) z1++;
      else if (v <= 22) z2++;
      else z3++;
    }
    return { oe: odd + ':' + (red.length - odd), zn: z1 + ':' + z2 + ':' + z3, sum: sum, zones: [z1, z2, z3] };
  }

  function ruleContext(history) {
    var n = history.length;
    var prev = history[n - 1] || { red: [] };
    var prevSet = [];
    for (var x = 0; x <= 33; x++) prevSet.push(false);
    for (var q = 0; q < prev.red.length; q++) prevSet[prev.red[q]] = true;

    var cnt = [];
    for (x = 0; x <= 33; x++) cnt.push(0);
    for (var j = Math.max(0, n - 100); j < n; j++) {
      var red = history[j].red || [];
      for (var k = 0; k < red.length; k++) cnt[red[k]]++;
    }
    var hot = 1, hotCount = -1;
    for (x = 1; x <= 33; x++) {
      if (cnt[x] > hotCount) { hotCount = cnt[x]; hot = x; }
    }

    var lastSeen = [];
    for (x = 0; x <= 33; x++) lastSeen.push(-1);
    for (j = n - 1; j >= 0; j--) {
      var rr = history[j].red || [];
      for (k = 0; k < rr.length; k++) if (lastSeen[rr[k]] < 0) lastSeen[rr[k]] = j;
    }
    var omission = [];
    omission.push(0);
    for (x = 1; x <= 33; x++) omission.push(lastSeen[x] < 0 ? n : (n - 1 - lastSeen[x]));

    var missing = [];
    for (x = 1; x <= 33; x++) if (cnt[x] === 0) missing.push(x);

    var blueCnt = [], blueLast = [];
    for (x = 0; x <= 16; x++) { blueCnt.push(0); blueLast.push(-1); }
    for (j = 0; j < n; j++) {
      var b = Number(history[j].blue);
      if (!(b >= 1 && b <= 16)) continue;
      blueCnt[b]++;
      if (blueLast[b] < 0) blueLast[b] = j;
    }
    var coldBlues = [];
    for (b = 1; b <= 16; b++) if (blueLast[b] < n - 30) coldBlues.push(b);

    return {
      n: n,
      prevRed: prev.red.slice(),
      prevSet: prevSet,
      prevShape: shapeOfRed(prev.red),
      hot: hot,
      hotCount: hotCount,
      cnt: cnt,
      omission: omission,
      missing: missing,
      blueCnt: blueCnt,
      blueLast: blueLast,
      coldBlues: coldBlues
    };
  }

  function rulesRankBlues(list, ctx) {
    return list.slice().sort(function (a, b) {
      var ca = ctx.blueCnt[a] || 0, cb = ctx.blueCnt[b] || 0;
      if (cb !== ca) return cb - ca;
      return a - b;
    });
  }

  function localRulesBlues(ctx, variant) {
    var all = [];
    for (var b = 1; b <= 16; b++) all.push(b);
    var pool = ctx.coldBlues.length ? ctx.coldBlues.slice() : all.slice();
    var coldRanked = rulesRankBlues(pool, ctx);
    var first = coldRanked[0];
    var second = null;
    if (variant === 'user-v1') {
      for (var i = 0; i < coldRanked.length; i++) {
        if (coldRanked[i] !== first) { second = coldRanked[i]; break; }
      }
      if (second === null) {
        for (i = 0; i < all.length; i++) if (all[i] !== first) { second = all[i]; break; }
      }
    } else {
      var hotRanked = rulesRankBlues(all, ctx);
      for (i = 0; i < hotRanked.length; i++) {
        if (hotRanked[i] !== first) { second = hotRanked[i]; break; }
      }
    }
    return [first, second];
  }

  function localRulesSeven(picked, ctx) {
    var best = -1, bestCnt = -1;
    for (var r = 1; r <= 33; r++) {
      if (picked.indexOf(r) >= 0) continue;
      if (ctx.prevSet[r]) continue;
      var c = ctx.cnt[r];
      if (c > bestCnt || (c === bestCnt && r < best)) { bestCnt = c; best = r; }
    }
    return best;
  }

  /** 枚举 C(33,6) 并按规则筛选，确定性选注（|和值−100.82| 最小，并列字典序） */
  function localRulesScan(history, variant, ctx) {
    ctx = ctx || ruleContext(history);
    var prevShape = ctx.prevShape;
    var hot = ctx.hot;
    var omission = ctx.omission;
    var prevSet = ctx.prevSet;
    var count = 0;
    var best = null, bestKey = Infinity;
    for (var a = 1; a <= 28; a++) {
      for (var b = a + 1; b <= 29; b++) {
        for (var c = b + 1; c <= 30; c++) {
          for (var d = c + 1; d <= 31; d++) {
            for (var e = d + 1; e <= 32; e++) {
              for (var f = e + 1; f <= 33; f++) {
                // R4 必含近 100 期最热号
                if (a !== hot && b !== hot && c !== hot && d !== hot && e !== hot && f !== hot) continue;
                // R2 恰好 1 个重号
                var rep = (prevSet[a] ? 1 : 0) + (prevSet[b] ? 1 : 0) + (prevSet[c] ? 1 : 0) + (prevSet[d] ? 1 : 0) + (prevSet[e] ? 1 : 0) + (prevSet[f] ? 1 : 0);
                if (rep !== 1) continue;
                // R1 形态 ≠ 上期
                var odd = (a % 2) + (b % 2) + (c % 2) + (d % 2) + (e % 2) + (f % 2);
                var oe = odd + ':' + (6 - odd);
                if (oe === prevShape.oe) continue;
                var z1 = (a <= 11 ? 1 : 0) + (b <= 11 ? 1 : 0) + (c <= 11 ? 1 : 0) + (d <= 11 ? 1 : 0) + (e <= 11 ? 1 : 0) + (f <= 11 ? 1 : 0);
                var z2 = (a >= 12 && a <= 22 ? 1 : 0) + (b >= 12 && b <= 22 ? 1 : 0) + (c >= 12 && c <= 22 ? 1 : 0) + (d >= 12 && d <= 22 ? 1 : 0) + (e >= 12 && e <= 22 ? 1 : 0) + (f >= 12 && f <= 22 ? 1 : 0);
                var z3 = 6 - z1 - z2;
                var zn = z1 + ':' + z2 + ':' + z3;
                if (zn === prevShape.zn) continue;
                if (variant === 'user-v2') {
                  if (oe !== '2:4' && oe !== '3:3' && oe !== '4:2') continue;
                  if (z1 === 0 || z2 === 0 || z3 === 0) continue;
                  var cold = (omission[a] >= 15 ? 1 : 0) + (omission[b] >= 15 ? 1 : 0) + (omission[c] >= 15 ? 1 : 0) + (omission[d] >= 15 ? 1 : 0) + (omission[e] >= 15 ? 1 : 0) + (omission[f] >= 15 ? 1 : 0);
                  if (cold !== 1) continue;
                }
                count++;
                var sum = a + b + c + d + e + f;
                var key = Math.abs(sum - 100.82) * 1000 + a + b / 100;
                if (key < bestKey) {
                  bestKey = key;
                  best = [a, b, c, d, e, f];
                }
              }
            }
          }
        }
      }
    }
    return { pick: best, count: count, ctx: ctx };
  }

  function ruleStatuses(variant, red, blue, ctx) {
    var meta = RULES_META[variant] || [];
    var shape = shapeOfRed(red);
    var prev = ctx.prevShape;
    var out = [];
    // R1
    var r1pass = shape.oe !== prev.oe && shape.zn !== prev.zn;
    var ev1 = '奇偶 ' + shape.oe + (shape.oe !== prev.oe ? ' ≠ ' : ' = ') + '上期 ' + prev.oe + '；区间 ' + shape.zn + (shape.zn !== prev.zn ? ' ≠ ' : ' = ') + '上期 ' + prev.zn;
    if (variant === 'user-v2') {
      r1pass = r1pass && (shape.oe === '2:4' || shape.oe === '3:3' || shape.oe === '4:2') && shape.zones[0] > 0 && shape.zones[1] > 0 && shape.zones[2] > 0;
      ev1 += '；奇偶比在 {2:4,3:3,4:2} 内；三区均非 0';
    }
    out.push({ id: 'R1', title: meta[0] ? meta[0].title : '形态', status: r1pass ? 'pass' : 'fail', evidence: ev1 });
    // R2
    var repeat = [];
    for (var i = 0; i < red.length; i++) if (ctx.prevSet[red[i]]) repeat.push(red[i]);
    out.push({
      id: 'R2', title: meta[1] ? meta[1].title : '重号',
      status: repeat.length === 1 ? 'pass' : 'fail',
      evidence: '与上期重号 ' + repeat.length + ' 个' + (repeat.length ? '：' + repeat.map(pad2).join('、') : '')
    });
    // R3
    if (variant === 'user-v1') {
      var missingHit = [];
      for (i = 0; i < red.length; i++) if (ctx.missing.indexOf(red[i]) >= 0) missingHit.push(red[i]);
      out.push({
        id: 'R3', title: meta[2] ? meta[2].title : '冷号',
        status: ctx.missing.length === 0 ? 'na' : (missingHit.length === 1 ? 'pass' : 'fail'),
        evidence: ctx.missing.length === 0
          ? '近 100 期未出号：0 个（双色球历史上该规则几乎从不触发）'
          : '近 100 期未出号：' + ctx.missing.map(pad2).join('、') + '；所选含 ' + missingHit.length + ' 个'
      });
    } else {
      var coldPool = [];
      for (var r = 1; r <= 33; r++) if (ctx.omission[r] >= 15) coldPool.push(r);
      var coldHit = [];
      for (i = 0; i < red.length; i++) if (ctx.omission[red[i]] >= 15) coldHit.push(red[i]);
      out.push({
        id: 'R3', title: meta[2] ? meta[2].title : '冷号',
        status: coldHit.length === 1 ? 'pass' : 'fail',
        evidence: '当前遗漏 ≥15 期红球：' + (coldPool.length ? coldPool.map(pad2).join('、') : '无') + '；所选含 ' + coldHit.length + ' 个' + (coldHit.length ? '（' + coldHit.map(pad2).join('、') + '）' : '')
      });
    }
    // R4
    var hasHot = red.indexOf(ctx.hot) >= 0;
    out.push({
      id: 'R4', title: meta[3] ? meta[3].title : '热号',
      status: hasHot ? 'pass' : 'fail',
      evidence: '近 100 期最热红球 ' + pad2(ctx.hot) + '（' + ctx.hotCount + ' 次），' + (hasHot ? '已包含' : '未包含')
    });
    return out;
  }

  function localRulesRecommend(history, variant) {
    var ctx = ruleContext(history);
    var scan = localRulesScan(history, variant, ctx);
    if (!scan.pick) return null;
    var seven = localRulesSeven(scan.pick, ctx);
    if (seven < 0) return null;
    var sevenRed = scan.pick.concat([seven]).sort(function (a, b) { return a - b; });
    var blues = localRulesBlues(ctx, variant);
    if (!blues[0] || !blues[1]) return null;
    var rules = ruleStatuses(variant, scan.pick, blues[0], ctx);
    var singleRationale = [
      '规则筛选后候选组合 ' + fmtInt(scan.count) + ' 组（枚举 C(33,6)=1,107,568 全部组合）',
      '确定性选注：|和值 − 100.82| 最小，并列按号码字典序；本注和值 ' + scan.pick.reduce(function (x, y) { return x + y; }, 0),
      '蓝球：近 30 期未出蓝球中全量出现最多者 ' + pad2(blues[0]) + (variant === 'user-v1' ? '，第 2 蓝取下一个冷蓝 ' + pad2(blues[1]) : '，第 2 蓝取全量最热且不同号 ' + pad2(blues[1]))
    ];
    var sevenRationale = [
      '第 7 个红球：不在已选 6 球与上期红球中，取近 100 期出现次数最多者（并列取小号）：' + pad2(seven),
      '7+2 = 7 红 × 2 蓝 = 14 注，投入 28 元；规则筛选不改变单注中奖概率。'
    ];
    return {
      mode: variant,
      single: { red: scan.pick.slice(), blue: blues[0], cost: 2, text: formatSingle(scan.pick, blues[0]), rationale: singleRationale },
      sevenTwo: { red: sevenRed, blue: blues.slice(), cost: 28, bets: 14, combos: makeCombos(sevenRed, blues), text: formatRed(sevenRed) + ' + ' + formatRed(blues), rationale: sevenRationale },
      rules: rules,
      candidateCount: scan.count,
      disclaimer: '规则模式按用户规则机械筛选并确定性选注，仅供研究娱乐；任何筛选方法都不改变单注中奖概率。'
    };
  }

  /** 规则放宽映射：analyze 产出的 fallback 代码 → 对应规则 */
  function fallbackRuleIds(code) {
    var c = String(code || '').toLowerCase();
    if (!c) return [];
    if (c.indexOf('no-cold') >= 0) return ['R3'];
    if (c.indexOf('relaxed-shape') >= 0) return ['R1'];
    if (c.indexOf('v1-rules') >= 0) return ['R1', 'R3'];
    if (c.indexOf('cold') >= 0) return ['R3'];
    if (c.indexOf('shape') >= 0) return ['R1'];
    return [];
  }

  /** 把 rec.fallback（如 no-cold / relaxed-shape / v1-rules）体现在规则清单里 */
  function decorateRulesWithFallback(rules, rec) {
    if (!rules || !rec || !rec.fallback) return rules;
    var ids = fallbackRuleIds(rec.fallback);
    var reason = rec.fallbackReason || '候选集为空或约束过严，已自动放宽';
    for (var i = 0; i < rules.length; i++) {
      if (ids.indexOf(rules[i].id) < 0) continue;
      rules[i] = {
        id: rules[i].id,
        title: rules[i].title,
        status: 'relaxed',
        evidence: rules[i].evidence,
        relaxed: true,
        fallbackCode: rec.fallback,
        fallbackReason: reason
      };
    }
    return rules;
  }

  /** 规则清单：优先用归档/引擎给的 rules，否则用号码 + 历史现场推导 */
  function buildRulesFromRec(variant, rec, history) {
    try {
      var ctx = ruleContext(history || getDraws());
      return decorateRulesWithFallback(ruleStatuses(variant, rec.single.red, rec.single.blue, ctx), rec);
    } catch (e) {
      return null;
    }
  }

  /** 当前期推荐：归档 → 引擎重算 → 本地兼容实现 */
  function getModeRecommendation(mode, list, stats, targetIssue) {
    var arch = archiveModeRec(targetIssue, mode);
    if (arch && validRecommend(arch)) {
      arch.rules = arch.rules || (mode === 'engine' ? null : buildRulesFromRec(mode, arch, list));
      if (arch.candidateCount == null && mode !== 'engine') {
        try { arch.candidateCount = localRulesScan(list, mode, ruleContext(list)).count; } catch (e) {}
      }
      return { rec: arch, source: 'archive', error: '' };
    }
    if (mode === 'engine') {
      var engine = getEngine();
      if (engine && typeof engine.recommend === 'function') {
        try {
          var r = engine.recommend(list, targetIssue);
          if (validRecommend(r)) {
            r.mode = 'engine';
            r.sevenTwo.combos = normalizeCombos(r);
            r.rationale = r.single && Array.isArray(r.single.rationale) ? r.single.rationale : [];
            r.sevenTwo.rationale = Array.isArray(r.sevenTwo.rationale) ? r.sevenTwo.rationale : [];
            return { rec: r, source: 'engine', error: '' };
          }
        } catch (e) { /* 降级 */ }
      }
      var local = localRecommend(stats, targetIssue);
      local.mode = 'engine';
      return { rec: local, source: 'local', error: '' };
    }
    var rules = window.SSQRules;
    if (rules && typeof rules.recommend === 'function') {
      try {
        var raw = rules.recommend(list, mode);
        var norm = normalizeModeRec(raw, mode);
        if (norm && validRecommend(norm)) {
          norm.rules = norm.rules || buildRulesFromRec(mode, norm, list);
          if (norm.candidateCount == null) norm.candidateCount = raw && isNum(raw.candidateCount) ? raw.candidateCount : null;
          return { rec: norm, source: 'rule-engine', error: '' };
        }
      } catch (e) { /* 降级到本地兼容实现 */ }
    }
    var lr = localRulesRecommend(list, mode);
    if (lr && validRecommend(lr)) return { rec: lr, source: 'local-rules', error: '' };
    return { rec: null, source: 'missing', error: '规则引擎与本地兼容实现均不可用' };
  }

  /** 某历史期的模式推荐（用于回放）：归档案优先，保证发布号 = 结算号 */
  function getModeRecForIssue(mode, list, index) {
    var issue = list[index].issue;
    var arch = archiveModeRec(issue, mode);
    if (arch && validRecommend(arch)) return { rec: arch, source: 'archive' };
    var history = list.slice(0, index);
    if (mode === 'engine') {
      var engine = getEngine();
      if (engine && typeof engine.recommend === 'function') {
        try {
          var r = engine.recommend(history, issue);
          if (validRecommend(r)) { r.mode = 'engine'; return { rec: r, source: 'engine' }; }
        } catch (e) {}
      }
      return { rec: localRecommend(computeLocalStats(history), issue), source: 'local' };
    }
    var rules = window.SSQRules;
    if (rules && typeof rules.recommend === 'function') {
      try {
        var raw = rules.recommend(history, mode);
        var norm = normalizeModeRec(raw, mode);
        if (norm && validRecommend(norm)) return { rec: norm, source: 'rule-engine' };
      } catch (e) {}
    }
    var lr = localRulesRecommend(history, mode);
    return (lr && validRecommend(lr)) ? { rec: lr, source: 'local-rules' } : { rec: null, source: 'missing' };
  }

  /** 兼容旧接口：默认引擎模式 */
  function getRecommendation(list, stats, targetIssue) {
    return getModeRecommendation('engine', list, stats, targetIssue);
  }

  // ---------- 号码格式化（复制用） ----------
  function formatRed(reds) {
    var out = [];
    for (var i = 0; i < reds.length; i++) out.push(pad2(Number(reds[i])));
    return out.join(' ');
  }
  function formatSingle(reds, blue) {
    return formatRed(reds) + ' + ' + pad2(Number(blue));
  }
  function comboLines(rec) {
    var combos = normalizeCombos(rec);
    var lines = [];
    for (var i = 0; i < combos.length; i++) {
      lines.push(formatSingle(combos[i].red, combos[i].blue));
    }
    return lines;
  }

  // ================================================================
  // 五、奖级与命中回放（样本外验证）
  // ================================================================
  var LEVEL_NAMES = ['未中奖', '一等奖', '二等奖', '三等奖', '四等奖', '五等奖', '六等奖'];

  function prizeLevel(redHits, blueHit) {
    if (redHits === 6 && blueHit) return 1;
    if (redHits === 6) return 2;
    if (redHits === 5 && blueHit) return 3;
    if (redHits === 5 || (redHits === 4 && blueHit)) return 4;
    if (redHits === 4 || (redHits === 3 && blueHit)) return 5;
    if (blueHit) return 6;
    return 0;
  }
  function levelName(lvl) { return LEVEL_NAMES[lvl] || '未中奖'; }
  function payoutFor(draw, lvl) {
    if (!lvl) return 0;
    return prizeMoney(draw, lvl);
  }

  /**
   * 最近 k 期逐期回放：只用第 i 期之前的数据生成推荐，再与第 i 期真实开奖对比。
   * 关键：recommend(draws.slice(0, i), draws[i].issue)，绝不把当期及之后数据喂给模型。
   */
  function computeHitTrack(list, k) {
    list = Array.isArray(list) ? list : [];
    var n = list.length;
    k = k || 20;
    k = Math.min(k, Math.max(0, n - 60));
    var rows = [];
    var engine = getEngine();
    var usedEngine = 0, usedLocal = 0, usedPublished = 0, invest = 0, payout = 0, redHits = 0, blueHits = 0;
    var red7Hits = 0, invest7 = 0, payout7 = 0, levelCounts = {};

    for (var i = n - k; i < n; i++) {
      if (i < 0) continue;
      var draw = list[i];
      var history = list.slice(0, i);
      var rec = null;
      var fromEngine = false;

      var pub = getPublishedRec(draw.issue); // 已发布号码优先, 与当期实际推荐一致
      if (pub) { rec = pub; fromEngine = true; usedPublished++; }
      else if (engine && typeof engine.recommend === 'function') {
        try {
          var r = engine.recommend(history, draw.issue);
          if (validRecommend(r)) { rec = r; fromEngine = true; }
        } catch (e) { rec = null; }
      }
      if (!rec) {
        var stats = computeLocalStats(history);
        rec = localRecommend(stats, draw.issue);
        fromEngine = false;
      }
      if (fromEngine) usedEngine++; else usedLocal++;

      var single = rec.single;
      var hits = countIntersect(single.red, draw.red);
      var blueHit = Number(single.blue) === Number(draw.blue);
      var lvl = prizeLevel(hits, blueHit);
      var money = payoutFor(draw, lvl);

      var seven = rec.sevenTwo || {};
      var sevenRed = Array.isArray(seven.red) ? seven.red : [];
      var sevenBlue = Array.isArray(seven.blue) ? seven.blue : [];
      var sevenRedHits = countIntersect(sevenRed, draw.red);
      var combos = normalizeCombos(rec);
      var sevenPayout = 0;
      for (var c = 0; c < combos.length; c++) {
        var ch = countIntersect(combos[c].red, draw.red);
        var cb = Number(combos[c].blue) === Number(draw.blue);
        sevenPayout += payoutFor(draw, prizeLevel(ch, cb));
      }

      invest += 2;
      payout += money;
      redHits += hits;
      blueHits += blueHit ? 1 : 0;
      red7Hits += sevenRedHits;
      invest7 += combos.length * 2;
      payout7 += sevenPayout;
      levelCounts[levelName(lvl)] = (levelCounts[levelName(lvl)] || 0) + 1;

      rows.push({
        issue: draw.issue,
        date: draw.date,
        week: draw.week,
        recRed: single.red.slice(),
        recBlue: Number(single.blue),
        actualRed: draw.red.slice(),
        actualBlue: Number(draw.blue),
        redHits: hits,
        blueHit: blueHit,
        level: lvl,
        levelName: levelName(lvl),
        payout: money,
        sevenRed: sevenRed.slice(),
        sevenBlue: sevenBlue.slice(),
        sevenRedHits: sevenRedHits,
        sevenPayout: sevenPayout,
        source: fromEngine ? 'engine' : 'local'
      });
    }

    return {
      n: rows.length,
      rows: rows,
      usedPublished: usedPublished,
      source: usedLocal === 0 && usedEngine > 0 ? 'engine' : (usedEngine === 0 ? 'local' : 'mixed'),
      invest: invest,
      payout: payout,
      roi: invest ? (payout - invest) / invest : 0,
      avgRedHits: rows.length ? redHits / rows.length : 0,
      blueHits: blueHits,
      blueRate: rows.length ? blueHits / rows.length : 0,
      avgSevenRedHits: rows.length ? red7Hits / rows.length : 0,
      invest7: invest7,
      payout7: payout7,
      roi7: invest7 ? (payout7 - invest7) / invest7 : 0,
      levelCounts: levelCounts,
      randomRedExpect: 6 * 6 / RED_TOTAL,        // 单式 6 红随机期望命中 ≈ 1.0909
      randomSevenRedExpect: 7 * 6 / RED_TOTAL,  // 7+2 的 7 红随机期望命中 ≈ 1.2727
      randomBlueExpect: 1 / BLUE_TOTAL          // 6.25%
    };
  }

  // ================================================================
  // 六、概率模型（规则常量 + 真实奖金/销量数据）
  // ================================================================
  function probabilityModel(list) {
    list = Array.isArray(list) ? list : [];

    // —— 浮动奖（一、二等奖）按「票加权」计算 ——
    // E[单注奖金] = Σ(单注奖金 × 中奖注数) / Σ中奖注数：
    // 某期 1 注 1000 万与某期 47 注各 212 万不能等权，必须按中奖票数加权。
    // 使用全部带中奖明细的期数（2011—2012 无明细自动跳过），另算近 100 期作敏感性参考。
    var w1Money = 0, w1Wins = 0, w2Money = 0, w2Wins = 0;
    var r1Money = 0, r1Wins = 0, r2Money = 0, r2Wins = 0;
    var lvl1Periods = 0;
    var w1WinsAll = 0, w1MoneyAll = 0;   // 缺失一等奖单注奖金按 0 元计入（保守交叉口径）
    var missingJackpotPeriods = 0, missingJackpotWins = 0;
    var w2MoneySimple = 0, w2PeriodsSimple = 0;
    var recentStart = Math.max(0, list.length - 100);
    var recent200Start = Math.max(0, list.length - 200);
    var allSample = 0, allSales = 0, allPayout = 0;
    var recentSample = 0, recentSales = 0, recentPayout = 0;

    for (var j = 0; j < list.length; j++) {
      var d = list[j];
      if (!d || !Array.isArray(d.prizes) || !d.prizes.length) continue;
      var isRecent100 = j >= recentStart;

      var p1 = findPrize(d, 1);
      if (p1 && Number(p1.wins) > 0) {
        var w1 = Number(p1.wins), m1 = Number(p1.money) > 0 ? Number(p1.money) : 0;
        w1WinsAll += w1;
        w1MoneyAll += w1 * m1;
        if (m1 > 0) {
          w1Money += w1 * m1;
          w1Wins += w1;
          lvl1Periods++;
          if (isRecent100) { r1Money += w1 * m1; r1Wins += w1; }
        } else {
          missingJackpotPeriods++;
          missingJackpotWins += w1;
        }
      }
      var p2 = findPrize(d, 2);
      if (p2 && Number(p2.wins) > 0 && Number(p2.money) > 0) {
        var w2 = Number(p2.wins), m2 = Number(p2.money);
        w2Money += w2 * m2;
        w2Wins += w2;
        w2MoneySimple += m2;
        w2PeriodsSimple++;
        if (isRecent100) { r2Money += w2 * m2; r2Wins += w2; }
      }

      // 实测返奖率只用同时具备销售额与完整中奖明细的期数
      if (isNum(d.sales) && d.sales > 0) {
        var payout = 0;
        for (var q = 0; q < d.prizes.length; q++) {
          var pr = d.prizes[q];
          if (!pr) continue;
          var lv = Number(pr.lvl);
          if (lv < 1 || lv > 6) continue;
          payout += (Number(pr.wins) || 0) * (Number(pr.money) || 0);
        }
        allSample++;
        allSales += d.sales;
        allPayout += payout;
        if (j >= recent200Start) {
          recentSample++;
          recentSales += d.sales;
          recentPayout += payout;
        }
      }
    }

    var usedFallback = false;
    var avg1 = w1Wins ? w1Money / w1Wins : 0;
    var avg2 = w2Wins ? w2Money / w2Wins : 0;
    if (!avg1) { avg1 = 6000000; usedFallback = true; }
    if (!avg2) { avg2 = 250000; usedFallback = true; }
    var avg1Recent = r1Wins ? r1Money / r1Wins : avg1;
    var avg2Recent = r2Wins ? r2Money / r2Wins : avg2;
    var avg1Zero = w1WinsAll ? w1MoneyAll / w1WinsAll : avg1;   // 一等奖缺失奖金按 0 元计
    var avg2Simple = w2PeriodsSimple ? w2MoneySimple / w2PeriodsSimple : avg2; // 二等奖简单平均

    // 固定奖：三 ~ 六等奖（元）
    var fixedPrizes = [
      { lvl: 3, name: '三等奖', cond: '5 红 + 1 蓝', combos: 162, prize: 3000 },
      { lvl: 4, name: '四等奖', cond: '5 红 + 0 蓝 / 4 红 + 1 蓝', combos: 7695, prize: 200 },
      { lvl: 5, name: '五等奖', cond: '4 红 + 0 蓝 / 3 红 + 1 蓝', combos: 137475, prize: 10 },
      { lvl: 6, name: '六等奖', cond: '2 / 1 / 0 红 + 1 蓝', combos: 1043640, prize: 5 }
    ];
    function evOf(a1, a2) {
      var ev = (1 * a1 + 15 * a2) / TOTAL_COMBOS;
      for (var k = 0; k < fixedPrizes.length; k++) ev += fixedPrizes[k].combos * fixedPrizes[k].prize / TOTAL_COMBOS;
      return ev;
    }

    var tiers = [
      { lvl: 1, name: '一等奖', cond: '6 红 + 1 蓝', combos: 1, prize: avg1, floating: true },
      { lvl: 2, name: '二等奖', cond: '6 红 + 0 蓝', combos: 15, prize: avg2, floating: true }
    ];
    for (var f = 0; f < fixedPrizes.length; f++) {
      var ft = fixedPrizes[f];
      tiers.push({ lvl: ft.lvl, name: ft.name, cond: ft.cond, combos: ft.combos, prize: ft.prize, floating: false });
    }

    var anyCombos = 0, evPer2 = 0, fixedEv = 0;
    for (var i = 0; i < tiers.length; i++) {
      var t = tiers[i];
      t.prob = t.combos / TOTAL_COMBOS;
      t.pct = t.prob * 100;
      t.oneIn = TOTAL_COMBOS / t.combos;
      t.ev = t.prob * t.prize;
      anyCombos += t.combos;
      evPer2 += t.ev;
      if (!t.floating) fixedEv += t.ev;
    }
    var evPer2Recent = evOf(avg1Recent, avg2Recent);
    var evPer2Zero = evOf(avg1Zero, avg2);
    var evPer2LeadCheck = evOf(avg1Zero, avg2Simple);

    return {
      totalCombos: TOTAL_COMBOS,
      tiers: tiers,
      anyCombos: anyCombos,
      anyPct: anyCombos / TOTAL_COMBOS * 100,
      evPer2: evPer2,
      returnRate: evPer2 / 2 * 100,
      fixedEv: fixedEv,
      fixedRate: fixedEv / 2 * 100,
      evPer2Recent: evPer2Recent,
      returnRateRecent: evPer2Recent / 2 * 100,
      evPer2Zero: evPer2Zero,
      returnRateZero: evPer2Zero / 2 * 100,
      evPer2LeadCheck: evPer2LeadCheck,
      returnRateLeadCheck: evPer2LeadCheck / 2 * 100,
      avgJackpotZero: avg1Zero,
      avgSecondSimple: avg2Simple,
      missingJackpotPeriods: missingJackpotPeriods,
      missingJackpotWins: missingJackpotWins,
      avgJackpot: avg1,
      avgSecond: avg2,
      avgJackpotRecent: avg1Recent,
      avgSecondRecent: avg2Recent,
      lvl1Periods: lvl1Periods,
      jackpotSample: lvl1Periods,
      usedFallback: usedFallback,
      actual: {
        sample: allSample,
        sales: allSales,
        payout: allPayout,
        rate: allSales ? allPayout / allSales : 0,
        recent: {
          sample: recentSample,
          sales: recentSales,
          payout: recentPayout,
          rate: recentSales ? recentPayout / recentSales : 0
        }
      }
    };
  }

  // ================================================================
  // 七、SVG 图表（全部手写，无任何图表库）
  // ================================================================
  function round2(v) { return Math.round(v * 100) / 100; }

  function niceCeil(v) {
    if (!isNum(v) || v <= 0) return 1;
    var mag = Math.pow(10, Math.floor(Math.log10(v)));
    var norm = v / mag;
    var step = norm <= 1 ? 1 : (norm <= 2 ? 2 : (norm <= 5 ? 5 : 10));
    return step * mag;
  }

  function svgWrap(w, h, inner, label) {
    return '<svg class="chart-svg" viewBox="0 0 ' + w + ' ' + h + '" preserveAspectRatio="xMidYMid meet" role="img" aria-label="' + esc(label || '图表') + '">' + inner + '</svg>';
  }

  function fmtTick(v, opts) {
    if (opts && typeof opts.valFmt === 'function') return opts.valFmt(v);
    return fmtInt(v);
  }

  /** 纵向柱状图；支持 68% 区间底纹与悬停提示 */
  function vBarChart(items, opts) {
    opts = opts || {};
    var w = opts.w || 620;
    var h = opts.h || 210;
    var padL = 40, padR = 10, padT = 20, padB = 26;
    var iw = w - padL - padR, ih = h - padT - padB;
    var n = items.length, i;
    var maxV = 0;
    for (i = 0; i < n; i++) if (items[i].value > maxV) maxV = items[i].value;
    var niceMax = niceCeil(maxV || 1);
    var gap = n > 1 ? Math.min(10, iw / n * 0.26) : 0;
    var bw = n ? (iw - gap * (n - 1)) / n : iw;
    if (bw < 1) bw = 1;
    var out = [];
    for (var g = 0; g <= 3; g++) {
      var gy = padT + ih - ih * g / 3;
      out.push('<line class="svg-grid" x1="' + padL + '" y1="' + round2(gy) + '" x2="' + (w - padR) + '" y2="' + round2(gy) + '"/>');
      out.push('<text class="chart-tick chart-tick--y" x="' + (padL - 6) + '" y="' + round2(gy + 3.5) + '" text-anchor="end">' + esc(fmtTick(niceMax * g / 3, opts)) + '</text>');
    }
    if (opts.band && n) {
      var b1 = Math.max(0, opts.band.from), b2 = Math.min(n - 1, opts.band.to);
      if (b2 >= b1) {
        var bx1 = padL + b1 * (bw + gap);
        var bx2 = padL + b2 * (bw + gap) + bw;
        out.push('<rect class="chart-band" x="' + round2(bx1) + '" y="' + padT + '" width="' + round2(bx2 - bx1) + '" height="' + ih + '"/>');
        if (opts.band.label) out.push('<text class="chart-band-label" x="' + round2((bx1 + bx2) / 2) + '" y="' + (padT - 6) + '" text-anchor="middle">' + esc(opts.band.label) + '</text>');
      }
    }
    for (i = 0; i < n; i++) {
      var v = Math.max(0, items[i].value);
      var bh = ih * v / niceMax;
      var x = padL + i * (bw + gap);
      var y = padT + ih - bh;
      out.push('<rect class="chart-bar ' + (opts.colorClass || 'bar-red') + '" x="' + round2(x) + '" y="' + round2(y) + '" width="' + round2(bw) + '" height="' + round2(bh) + '" rx="2"><title>' + esc(items[i].title || (items[i].label + '：' + fmtTick(items[i].value, opts))) + '</title></rect>');
      if (opts.showValues && n <= 9) {
        out.push('<text class="chart-val" x="' + round2(x + bw / 2) + '" y="' + round2(y - 5) + '" text-anchor="middle">' + esc(fmtTick(v, opts)) + '</text>');
      }
      if (i % (opts.labelEvery || 1) === 0) {
        out.push('<text class="chart-tick" x="' + round2(x + bw / 2) + '" y="' + (h - 8) + '" text-anchor="middle">' + esc(items[i].label) + '</text>');
      }
    }
    return svgWrap(w, h, out.join(''), opts.aria || '柱状图');
  }

  /** 横向条形图（遗漏排行） */
  function hBarChart(items, opts) {
    opts = opts || {};
    var w = opts.w || 330;
    var rowH = opts.rowH || 24;
    var n = items.length;
    var h = n * rowH + 22;
    var padL = 34, padR = 44, padT = 4, padB = 14;
    var iw = w - padL - padR;
    var maxV = 1, i;
    for (i = 0; i < n; i++) if (items[i].value > maxV) maxV = items[i].value;
    var out = [];
    for (i = 0; i < n; i++) {
      var y = padT + i * rowH;
      var bh = rowH * 0.54;
      var bw = iw * Math.max(0, items[i].value) / maxV;
      out.push('<text class="chart-tick chart-tick--num" x="' + (padL - 8) + '" y="' + round2(y + rowH / 2 + 4) + '" text-anchor="end">' + esc(items[i].label) + '</text>');
      out.push('<rect class="chart-track" x="' + padL + '" y="' + round2(y + (rowH - bh) / 2) + '" width="' + iw + '" height="' + round2(bh) + '" rx="2"/>');
      if (bw > 0) {
        out.push('<rect class="chart-bar ' + (opts.colorClass || 'bar-red') + '" x="' + padL + '" y="' + round2(y + (rowH - bh) / 2) + '" width="' + round2(bw) + '" height="' + round2(bh) + '" rx="2"><title>' + esc(items[i].title || items[i].label) + '</title></rect>');
      }
      out.push('<text class="chart-val chart-val--x" x="' + (padL + iw + 5) + '" y="' + round2(y + rowH / 2 + 4) + '">' + esc(items[i].value + (opts.suffix || '')) + '</text>');
    }
    return svgWrap(w, h, out.join(''), opts.aria || '条形图');
  }

  /** 折线图（可带面积填充与末端标注） */
  function lineChart(points, opts) {
    opts = opts || {};
    var w = opts.w || 620;
    var h = opts.h || 240;
    var padL = opts.padL || 46, padR = 16, padT = 18, padB = 28;
    var iw = w - padL - padR, ih = h - padT - padB;
    var n = points.length, i;
    var minV = Infinity, maxV = -Infinity;
    for (i = 0; i < n; i++) {
      var vv = points[i].value;
      if (!isNum(vv)) continue;
      if (vv < minV) minV = vv;
      if (vv > maxV) maxV = vv;
    }
    if (!isFinite(minV)) { minV = 0; maxV = 1; }
    if (minV === maxV) { minV -= 1; maxV += 1; }
    var padding = (maxV - minV) * 0.14;
    var lo = opts.minV != null ? opts.minV : Math.max(0, minV - padding);
    var hi = opts.maxV != null ? opts.maxV : maxV + padding;
    if (hi <= lo) hi = lo + 1;
    var out = [];
    for (var g = 0; g <= 3; g++) {
      var gy = padT + ih - ih * g / 3;
      var gv = lo + (hi - lo) * g / 3;
      out.push('<line class="svg-grid" x1="' + padL + '" y1="' + round2(gy) + '" x2="' + (w - padR) + '" y2="' + round2(gy) + '"/>');
      out.push('<text class="chart-tick chart-tick--y" x="' + (padL - 6) + '" y="' + round2(gy + 3.5) + '" text-anchor="end">' + esc(fmtTick(gv, opts)) + '</text>');
    }
    var pts = [];
    for (i = 0; i < n; i++) {
      var px = padL + (n === 1 ? iw / 2 : iw * i / (n - 1));
      var py = padT + ih - ih * (points[i].value - lo) / (hi - lo);
      pts.push([px, py]);
    }
    var linePath = '';
    for (i = 0; i < pts.length; i++) {
      linePath += (i === 0 ? 'M' : ' L') + round2(pts[i][0]) + ',' + round2(pts[i][1]);
    }
    if (pts.length > 1) {
      var areaPath = linePath + ' L' + round2(pts[pts.length - 1][0]) + ',' + round2(padT + ih) + ' L' + round2(pts[0][0]) + ',' + round2(padT + ih) + ' Z';
      out.push('<path class="chart-area ' + (opts.colorClass || 'line-red') + '" d="' + areaPath + '"/>');
      out.push('<path class="chart-line ' + (opts.colorClass || 'line-red') + '" d="' + linePath + '"/>');
    }
    for (i = 0; i < pts.length; i++) {
      if (n <= 30) {
        out.push('<circle class="chart-dot ' + (opts.colorClass || 'line-red') + '" cx="' + round2(pts[i][0]) + '" cy="' + round2(pts[i][1]) + '" r="' + (i === n - 1 ? 3.6 : 2.4) + '"><title>' + esc(points[i].label + '：' + (points[i].display || points[i].value)) + '</title></circle>');
      }
      var every = opts.labelEvery || Math.max(1, Math.ceil(n / 8));
      if (i % every === 0 || i === n - 1) {
        out.push('<text class="chart-tick" x="' + round2(pts[i][0]) + '" y="' + (h - 9) + '" text-anchor="middle">' + esc(points[i].label) + '</text>');
      }
    }
    if (opts.lastLabel && pts.length) {
      var last = pts[pts.length - 1];
      out.push('<text class="chart-val" x="' + round2(last[0] - 4) + '" y="' + round2(last[1] - 9) + '" text-anchor="end">' + esc(opts.lastLabel) + '</text>');
    }
    return svgWrap(w, h, out.join(''), opts.aria || '折线图');
  }

  function heatColor(alpha, rgb) {
    return 'rgba(' + rgb + ',' + alpha.toFixed(3) + ')';
  }

  function compositeLum(alpha, rgb) {
    var parts = rgb.split(',');
    var bg = 255;
    var lum = 0;
    for (var i = 0; i < 3; i++) {
      var c = (Number(parts[i]) * alpha + bg * (1 - alpha)) / 255;
      lum += (c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4)) * (i === 0 ? 0.2126 : (i === 1 ? 0.7152 : 0.0722));
    }
    return lum;
  }

  // ================================================================
  // 八、通用 UI 片段
  // ================================================================
  var ICON_COPY = '<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V6a2 2 0 0 1 2-2h9"/></svg>';

  function ballHTML(num, kind, size) {
    var n = Number(num);
    return '<span class="ball ball--' + kind + (size ? ' ball--' + size : '') + '" aria-label="' + (kind === 'blue' ? '蓝球' : '红球') + pad2(n) + '">' + pad2(n) + '</span>';
  }

  function ballsHTML(reds, blue, size) {
    var out = ['<div class="ball-row">'];
    for (var i = 0; i < reds.length; i++) out.push(ballHTML(reds[i], 'red', size));
    if (blue !== null && blue !== undefined && blue !== '') {
      out.push('<span class="ball-sep" aria-hidden="true">+</span>');
      out.push(ballHTML(blue, 'blue', size));
    }
    out.push('</div>');
    return out.join('');
  }

  function ballsMultiHTML(reds, blues, size) {
    var out = ['<div class="ball-row">'];
    for (var i = 0; i < reds.length; i++) out.push(ballHTML(reds[i], 'red', size));
    out.push('<span class="ball-sep" aria-hidden="true">+</span>');
    for (var j = 0; j < blues.length; j++) out.push(ballHTML(blues[j], 'blue', size));
    out.push('</div>');
    return out.join('');
  }

  function miniBalls(reds, blue) {
    var out = [];
    for (var i = 0; i < reds.length; i++) out.push('<span class="mini-ball mini-ball--red">' + pad2(reds[i]) + '</span>');
    if (blue !== null && blue !== undefined) out.push('<span class="mini-ball mini-ball--blue">' + pad2(blue) + '</span>');
    return '<span class="mini-balls">' + out.join('') + '</span>';
  }

  /** 多个蓝球的 mini 球组（7+2 用） */
  function miniBallsMulti(reds, blues) {
    var out = [];
    for (var i = 0; i < reds.length; i++) out.push('<span class="mini-ball mini-ball--red">' + pad2(reds[i]) + '</span>');
    for (var j = 0; j < blues.length; j++) out.push('<span class="mini-ball mini-ball--blue">' + pad2(blues[j]) + '</span>');
    return '<span class="mini-balls">' + out.join('') + '</span>';
  }

  function copyButton(text, label, cls) {
    // 多行文本（14 注）用 &#10; 保留换行，HTML 属性里的字面换行会被折叠
    var attr = esc(text).split(NL).join('&#10;');
    return '<button class="btn ' + (cls || 'btn-primary') + ' btn-copy" type="button" data-copy="' + attr + '" data-label="' + esc(label) + '">' + ICON_COPY + '<span class="btn-label">' + esc(label) + '</span></button>';
  }

  function figureHTML(label, value, note) {
    return '<div class="figure"><span class="figure-label">' + esc(label) + '</span><b class="figure-value">' + value + '</b>' + (note ? '<em class="figure-note">' + note + '</em>' : '') + '</div>';
  }

  var state = {
    table: { year: '', q: '' },
    mode: 'engine',
    rec: null,
    recSource: 'local',
    recMode: 'engine',
    recError: '',
    targetIssue: '',
    hit: null,
    next: null,
    countdownTimer: null,
    engineTimer: null,
    engineTries: 0,
    rulesTimer: null,
    rulesTries: 0,
    rulesRows: null,
    rulesSummaryData: null,
    rulesCacheKey: ''
  };

  var MODE_STORE_KEY = 'ssq-mode';
  function readStoredMode() {
    try {
      var m = localStorage.getItem(MODE_STORE_KEY);
      if (m && MODE_ORDER.indexOf(m) >= 0) return m;
    } catch (e) { /* file:// 下 localStorage 可能不可用 */ }
    return 'engine';
  }

  // ================================================================
  // 九、首屏：最新开奖 / 倒计时 / 开奖日历
  // ================================================================
  function renderLatest(list) {
    var d = list[list.length - 1];
    var html = [];
    html.push('<div class="latest-head">');
    html.push('<div class="latest-title">');
    html.push('<p class="eyebrow">LATEST DRAW · 最新开奖</p>');
    html.push('<h2 class="latest-issue">第 <strong>' + esc(d.issue) + '</strong> 期</h2>');
    html.push('<p class="latest-date">' + esc(d.date) + ' ' + esc(d.week ? '周' + d.week : dayCn(d.date)) + '</p>');
    html.push('</div>');
    html.push('<span class="pill pill--ok"><i class="dot"></i>已开奖</span>');
    html.push('</div>');
    html.push(ballsHTML(d.red, d.blue, 'xl'));

    html.push('<div class="figure-grid">');
    html.push(figureHTML('本期销售额', fmtMoney(d.sales), d.sales ? '全国投注总额' : '2011—2012 数据缺失'));
    html.push(figureHTML('奖池滚存', fmtMoney(d.pool), d.pool ? '下期一等奖奖池' : '数据缺失'));
    var p1w = prizeWins(d, 1), p1m = prizeMoney(d, 1);
    var p2w = prizeWins(d, 2), p2m = prizeMoney(d, 2);
    html.push(figureHTML('一等奖', p1w ? p1w + ' 注' : '—', p1m ? '单注 ' + fmtWan(p1m) : '暂无明细'));
    html.push(figureHTML('二等奖', p2w ? p2w + ' 注' : '—', p2m ? '单注 ' + fmtWan(p2m) : '暂无明细'));
    html.push('</div>');

    if (d.provinces) {
      html.push('<p class="latest-prov" title="' + esc(d.provinces) + '"><b>一等奖分布</b>' + esc(d.provinces) + '</p>');
    }
    html.push('<p class="latest-note"><b>开奖信息</b>每周二 / 四 / 日 21:15 开奖；销售额、奖池与中奖明细来自中国福利彩票发行管理中心。</p>');
    if (d.note) {
      html.push('<p class="latest-rule"><b>本期规则提示</b>' + esc(d.note) + '</p>');
    }
    $('latestPanel').innerHTML = html.join('');
  }

  function renderCountdown() {
    var list = getDraws();
    if (!list.length) return;
    var latest = list[list.length - 1].issue;
    var nexts = nextDraws(3, latest);
    if (!nexts.length) return;
    state.next = nexts[0];
    var target = nexts[0];
    var html = [];
    html.push('<div class="countdown-head">');
    html.push('<div>');
    html.push('<p class="eyebrow">NEXT DRAW · 下期开奖</p>');
    html.push('<h3 class="countdown-issue">第 <strong>' + esc(target.issue) + '</strong> 期</h3>');
    html.push('<p class="countdown-time">' + fullDay(target.at) + '</p>');
    html.push('</div>');
    html.push('<span class="pill pill--accent"><i class="dot"></i>倒计时</span>');
    html.push('</div>');
    html.push('<div class="cd-grid">');
    html.push('<div class="cd-cell"><b id="cdDays">--</b><span>天</span></div>');
    html.push('<div class="cd-cell"><b id="cdHours">--</b><span>时</span></div>');
    html.push('<div class="cd-cell"><b id="cdMins">--</b><span>分</span></div>');
    html.push('<div class="cd-cell"><b id="cdSecs">--</b><span>秒</span></div>');
    html.push('</div>');
    html.push('<p class="cd-hint">开奖时间：每周二、四、日 21:15（以官方公告为准）。</p>');
    $('countdownPanel').innerHTML = html.join('');
    tickCountdown();
    renderSchedule(nexts);
  }

  function tickCountdown() {
    if (!state.next) return;
    var diff = state.next.at.getTime() - Date.now();
    if (diff <= 0) {
      renderCountdown();
      return;
    }
    var days = Math.floor(diff / 86400000);
    var hours = Math.floor(diff % 86400000 / 3600000);
    var mins = Math.floor(diff % 3600000 / 60000);
    var secs = Math.floor(diff % 60000 / 1000);
    var map = { cdDays: days, cdHours: hours, cdMins: mins, cdSecs: secs };
    for (var id in map) {
      if (!Object.prototype.hasOwnProperty.call(map, id)) continue;
      var el = $(id);
      if (el) el.textContent = pad2(map[id]);
    }
  }

  function renderSchedule(nexts) {
    var html = ['<p class="eyebrow">UPCOMING · 开奖日历</p>', '<ul class="schedule-list">'];
    for (var i = 0; i < nexts.length; i++) {
      html.push('<li' + (i === 0 ? ' class="is-next"' : '') + '>');
      html.push('<span class="s-issue">' + esc(nexts[i].issue) + '</span>');
      html.push('<span class="s-day">' + shortDay(nexts[i].at) + ' 21:15</span>');
      html.push(i === 0 ? '<span class="s-tag">下期</span>' : '<span class="s-tag s-tag--muted">待开</span>');
      html.push('</li>');
    }
    html.push('</ul>');
    html.push('<p class="s-note">期号按最新数据顺延推算，仅供参考；跨年首期自动重置为 001。</p>');
    $('schedulePanel').innerHTML = html.join('');
  }

  // ================================================================
  // 十、推荐区（2 元单式 / 28 元 7+2）
  // ================================================================
  // ----------------------------------------------------------------
  // 派奖信息：优先读取 window.__JL__（吉林专区）中 2026 双色球派奖条目；
  // 取不到时用下方常量兜底。硬编码数据来源（2026-11-11 核实）：
  //   中国福利彩票发行管理中心 2026-11-02 关于开展 2026 年双色球派奖活动的公告
  //     —— 12 亿元，自第 2026128 期起，单票 ≥20 元参与；二等奖特别奖 3.6 亿元、
  //        六等奖翻番奖 8.4 亿元（每注加派 5 元，5 元 → 10 元）。
  //   第 2026129 期已派发数据（二等奖特别奖 172 注 × 116,279 元、
  //     六等奖翻番奖 8,932,937 注、剩余 759,422,365 元）由 Lead 据官方中奖明细核实。
  // 注意：未获取到可独立复核的上述当期派发明细 URL，故仅标注数据来源与核实日期。
  // ----------------------------------------------------------------
  var PROMO = {
    active: true,
    title: '2026 年双色球 12 亿元派奖进行中',
    startIssue: '2026128',
    endIssue: '2026145',   // 2026128 起预排 18 期
    startDate: '2026-11-08',
    announcedAt: '2026-11-02',
    threshold: 20,
    sourceName: '中国福利彩票发行管理中心 2026-11-02 公告',
    url: '',
    secondPool: 360000000,
    secondPerIssue: 20000000,
    secondCap: 5000000,
    sixthPool: 840000000,
    latest: {
      issue: '2026129',
      secondWins: 172,
      secondMoney: 116279,
      sixthWins: 8932937,
      remaining: 759422365
    }
  };

  function getPromo() {
    var promo = {
      active: PROMO.active,
      title: PROMO.title,
      startIssue: PROMO.startIssue,
      endIssue: PROMO.endIssue,
      startDate: PROMO.startDate,
      announcedAt: PROMO.announcedAt,
      threshold: PROMO.threshold,
      sourceName: PROMO.sourceName,
      url: PROMO.url,
      secondPool: PROMO.secondPool,
      secondPerIssue: PROMO.secondPerIssue,
      secondCap: PROMO.secondCap,
      sixthPool: PROMO.sixthPool,
      latest: PROMO.latest,
      summary: '',
      fromJilin: false
    };
    var jl = window.__JL__;
    if (!jl) return promo;
    var pools = [];
    if (Array.isArray(jl.policies)) pools = pools.concat(jl.policies);
    if (Array.isArray(jl.alerts)) pools = pools.concat(jl.alerts);
    for (var i = 0; i < pools.length; i++) {
      var it = pools[i];
      if (!it) continue;
      var text = String(it.title || '') + ' ' + String(it.summary || '') + ' ' + String(it.content || '');
      if (text.indexOf('派奖') === -1) continue;
      if (text.indexOf('2026') === -1 && text.indexOf('2026128') === -1) continue;
      if (text.indexOf('20元') === -1 && text.indexOf('≥20') === -1) continue;
      promo.fromJilin = true;
      if (it.summary) promo.summary = it.summary;
      else if (it.content) promo.summary = it.content;
      if (it.source) promo.sourceName = it.source;
      if (it.date) promo.announcedAt = it.date;
      if (it.url) promo.url = safeUrl(it.url);
      break;
    }
    return promo;
  }

  function renderPromo(promo) {
    var box = $('promoBanner');
    if (!box) return;
    if (!promo.active) {
      box.hidden = true;
      box.innerHTML = '';
      return;
    }
    box.hidden = false;
    var lt = promo.latest;
    var html = [];
    html.push('<div class="promo-mark" aria-hidden="true"><b>12</b><span>亿元</span></div>');
    html.push('<div class="promo-body">');
    html.push('<p class="promo-kicker">PROMOTION · 派奖进行中</p>');
    html.push('<h3>' + esc(promo.title) + '</h3>');
    html.push('<p class="promo-desc">自第 <b>' + esc(promo.startIssue) + '</b> 期（' + esc(promo.startDate) + ' 开奖）起开展约 12 亿元派奖：<b>单票金额 ≥ ' + promo.threshold + ' 元</b>才参与，2 元单式不参与。</p>');
    html.push('<ul class="promo-rules">');
    html.push('<li><b>二等奖特别奖</b>：总额 ' + fmtPromoMoney(promo.secondPool) + '，每期 ' + fmtPromoMoney(promo.secondPerIssue) + '，单注封顶 ' + fmtPromoMoney(promo.secondCap) + '。</li>');
    html.push('<li><b>六等奖翻番奖</b>：单票 ≥ ' + promo.threshold + ' 元的六等奖每注加派 5 元（5 元 → 10 元）。</li>');
    if (lt) {
      html.push('<li><b>第 ' + esc(lt.issue) + ' 期已派发</b>：二等奖特别奖 ' + fmtInt(lt.secondWins) + ' 注 × ' + fmtInt(lt.secondMoney) + ' 元；六等奖翻番奖 ' + fmtInt(lt.sixthWins) + ' 注；派奖资金剩余 ' + fmtPromoMoney(lt.remaining) + '。</li>');
    }
    html.push('</ul>');
    if (promo.summary) html.push('<p class="promo-summary">' + esc(promo.summary) + '</p>');
    var src = esc(promo.sourceName || '中国福利彩票发行管理中心');
    html.push('<p class="promo-source">来源：' + (promo.url ? '<a href="' + esc(promo.url) + '" target="_blank" rel="noopener noreferrer">' + src + '</a>' : src) + ' · ' + esc(promo.announcedAt) + ' 公告 · 派奖规则与剩余资金以官方公告为准。</p>');
    html.push('</div>');
    box.innerHTML = html.join('');
  }

  function promoEligHTML(kind) {
    if (kind === 'single') {
      return '<p class="promo-elig promo-elig--no"><b>派奖资格：不参与</b>单票 2 元 &lt; ' + PROMO.threshold + ' 元门槛，仅计基础奖级</p>';
    }
    return '<p class="promo-elig promo-elig--yes"><b>派奖资格：参与（≥' + PROMO.threshold + ' 元）</b>六等奖每注 5 元 → 10 元；二等奖命中可叠加特别奖</p>';
  }

  function renderModeSwitch() {
    var box = $('modeSwitch');
    if (!box) return;
    var tabs = box.querySelectorAll('.mode-tab');
    for (var i = 0; i < tabs.length; i++) {
      var active = tabs[i].getAttribute('data-mode') === state.mode;
      tabs[i].classList.toggle('is-active', active);
      tabs[i].setAttribute('aria-selected', active ? 'true' : 'false');
    }
    var desc = $('modeDesc');
    if (desc) desc.textContent = MODE_META[state.mode] ? MODE_META[state.mode].desc : '';
  }

  function setMode(mode) {
    if (MODE_ORDER.indexOf(mode) < 0) return;
    state.mode = mode;
    try { localStorage.setItem(MODE_STORE_KEY, mode); } catch (e) { /* 忽略 */ }
    renderModeSwitch();
    if (state.stats) safe('推荐', function () { renderRecommendation(getDraws(), state.stats); });
  }

  function renderRecommendation(list, stats) {
    var latest = stats.lastIssue || '';
    var nexts = nextDraws(1, latest);
    var targetIssue, targetAt;
    if (nexts.length) {
      targetIssue = nexts[0].issue;
      targetAt = nexts[0].at;
    } else {
      targetIssue = nextIssueAfter(latest, new Date(Date.now() + 86400000));
      targetAt = null;
    }
    state.targetIssue = targetIssue;
    renderModeSwitch();

    var mode = state.mode;
    var res = getModeRecommendation(mode, list, stats, targetIssue);
    state.rec = res.rec;
    state.recSource = res.source;
    state.recMode = mode;
    state.recError = res.error || '';

    var meta = '第 ' + targetIssue + ' 期 · ' + (targetAt ? fullDay(targetAt) : '开奖时间待定') + ' · ' + modeTitle(mode) + ' · 基于 ' + stats.count + ' 期开奖数据';
    if (res.source === 'archive') meta += ' · 大模型选号 · 已发布归档';
    else if (res.source === 'engine') {
      var engine = getEngine();
      meta += ' · 计算引擎 v' + (engine && engine.VERSION ? engine.VERSION : '1.0');
    } else if (res.source === 'rule-engine') {
      var rulesEngine = window.SSQRules;
      meta += ' · 规则引擎 v' + (rulesEngine && rulesEngine.VERSION ? rulesEngine.VERSION : '1.0');
    } else if (res.source === 'local-rules') meta += ' · 本地规则兼容实现';
    else if (res.source === 'local') meta += ' · 本地保底评分';
    $('recommendMeta').textContent = meta;

    safe('派奖提示', function () { renderPromo(getPromo()); });
    if (!res.rec) {
      renderRecUnavailable(res);
      return;
    }
    renderRecSingle(res);
    renderRecSeven(res);
    renderRecFoot(res);
    renderRecRules(res);
  }

  function renderRecUnavailable(res) {
    var html = '<div class="rec-head"><div><p class="rec-label">' + esc(modeShort(state.mode)) + ' · 暂不可用</p><h3 class="rec-title">' + esc(modeTitle(state.mode)) + '</h3></div></div>' +
      '<div class="notice notice--warn"><div class="notice-body"><strong>该模式暂不可用</strong><p>' + esc(res.error || '规则引擎尚未加载，且本地兼容实现未返回结果。') + '</p></div><button class="btn btn-ghost btn-sm" type="button" data-action="retry-rules">重试加载规则引擎</button></div>';
    $('recSingle').innerHTML = html;
    $('recSeven').innerHTML = html;
    $('recFoot').innerHTML = '';
    var box = $('recRules');
    if (box) { box.hidden = true; box.innerHTML = ''; }
  }

  function renderModeChip(res) {
    var label = modeShort(res.rec && res.rec.mode ? res.rec.mode : state.mode);
    var src = modeSourceLabel(res.source);
    return '<span class="mode-chip">' + esc(label) + '</span><span class="mode-src-chip mode-src-chip--' + esc(res.source) + '">' + esc(src) + '</span>';
  }

  function rulesShapeLine(rec, kind) {
    if (state.mode === 'engine' || !rec) return '';
    var red = kind === 'single' ? rec.single.red : rec.sevenTwo.red;
    var shape = shapeOfRed(red);
    var blueText = kind === 'single' ? pad2(rec.single.blue) : formatRed(rec.sevenTwo.blue);
    return '<p class="rules-shape-line">和值 <b>' + shape.sum + '</b> · 奇偶 <b>' + shape.oe + '</b>（' + red.length + ' 球） · 三区 <b>' + shape.zn + '</b> · 蓝球 <b>' + blueText + '</b></p>';
  }

  function candidateChips(rec, forSeven) {
    if (!rec || rec.candidateCount == null) return '';
    return '<div class="filter-chips"><span class="chip"><span class="chip-key">候选组合</span>' + fmtInt(rec.candidateCount) + ' / 1,107,568</span></div>';
  }

  function renderRecRules(res) {
    var box = $('recRules');
    if (!box) return;
    var rec = res.rec;
    if (!rec || state.mode === 'engine') {
      box.hidden = true;
      box.innerHTML = '';
      return;
    }
    var variant = rec.mode || state.mode;
    var rules = decorateRulesWithFallback(rec.rules || buildRulesFromRec(variant, rec, getDraws()) || [], rec);
    box.hidden = false;
    var html = [];
    html.push('<article class="card rec-rules-card">');
    html.push('<div class="rules-head"><div><p class="rec-label">RULE CHECK · 规则清单</p><h3>' + esc(modeTitle(variant)) + ' 规则逐条校验</h3></div>');
    if (rec.candidateCount != null) {
      html.push('<span class="pill ' + (rec.candidateCount === 0 ? 'pill--warn' : 'pill--accent') + '">候选组合 ' + fmtInt(rec.candidateCount) + ' 组' + (rec.candidateCount === 0 ? '（已放宽）' : '') + '</span>');
    }
    if (rec.fallback) {
      html.push('<span class="pill pill--warn">规则放宽：' + esc(rec.fallback) + '</span>');
    }
    html.push('</div>');
    if (rec.fallback && rec.fallbackReason) {
      html.push('<p class="rules-relaxed-note">放宽原因：' + esc(rec.fallbackReason) + '。仍按放宽后的候选集确定性选注，不改变单注中奖概率。</p>');
    }
    html.push('<ol class="rule-checks">');
    for (var i = 0; i < rules.length; i++) {
      var r = rules[i];
      var st = r.status === 'pass' ? 'pass'
        : ((r.status === 'na' || r.status === 'skip') ? 'na'
        : ((r.status === 'relaxed' || r.relaxed) ? 'relaxed' : 'fail'));
      var icon = st === 'pass' ? '✓' : (st === 'na' ? '—' : (st === 'relaxed' ? '宽' : '✗'));
      var ev = r.evidence || '';
      if (st === 'relaxed') ev += '（放宽原因：' + (r.fallbackReason || '候选集为空或约束过严') + '；回退标记：' + (r.fallbackCode || rec.fallback || '—') + '）';
      html.push('<li class="rule-check rule-check--' + st + '">');
      html.push('<span class="rule-id">' + esc(r.id || ('R' + (i + 1))) + '</span>');
      html.push('<span class="rule-flag" aria-label="' + (st === 'pass' ? '通过' : (st === 'na' ? '未触发' : (st === 'relaxed' ? '已放宽' : '不满足'))) + '">' + icon + '</span>');
      html.push('<div class="rule-body"><b>' + esc(r.title || '') + (st === 'relaxed' ? ' <span class="rule-relaxed-tag">放宽</span>' : '') + '</b><p>' + esc(ev) + '</p></div>');
      html.push('</li>');
    }
    html.push('</ol>');
    html.push('<p class="rule-foot">候选集由 C(33,6)=1,107,568 种等可能组合机械筛选而来；每种组合中奖概率完全相同，规则只改变"选哪一注"，不改变中奖概率。' + (res.source === 'local-rules' ? ' 当前规则引擎尚未就绪，以上由本地兼容实现计算（加载后自动切换为规则引擎结果）。' : '') + '</p>');
    html.push('</article>');
    box.innerHTML = html.join('');
  }

  function noticeHTML(res) {
    if (res.source === 'archive' || res.source === 'engine' || res.source === 'rule-engine') return '';
    var title, desc, action;
    if (res.source === 'missing') {
      title = '规则引擎加载中';
      desc = 'assets/rule-engine.js 尚未就绪，且本地兼容实现未能返回结果。';
      action = 'retry-rules';
    } else if (res.source === 'local-rules') {
      title = '规则引擎加载中';
      desc = '当前使用本地规则兼容实现，结果与规则引擎应一致；规则引擎加载后自动切换为正式结果。';
      action = 'retry-rules';
    } else {
      title = '计算引擎加载中';
      desc = 'assets/engine.js 尚未就绪。以下为本站内置的本地保底评分，引擎加载后自动替换为正式推荐。';
      action = 'retry-engine';
    }
    return '<div class="notice notice--warn"><div class="notice-body"><strong>' + esc(title) + '</strong><p>' + esc(desc) + '</p></div>' +
      '<button class="btn btn-ghost btn-sm" type="button" data-action="' + action + '">重试加载</button></div>';
  }

  function filterChips(rec) {
    var f = rec.filters || {};
    var chips = [];
    if (f.sumRange && f.sumRange.length === 2) chips.push(['和值', f.sumRange[0] + '—' + f.sumRange[1]]);
    if (f.spanRange && f.spanRange.length === 2) chips.push(['跨度', f.spanRange[0] + '—' + f.spanRange[1]]);
    if (f.oddEven) chips.push(['奇偶', f.oddEven]);
    if (f.zone) chips.push(['三区', f.zone]);
    if (f.ac) chips.push(['AC', f.ac]);
    if (!chips.length) return '';
    var out = ['<div class="filter-chips">'];
    for (var i = 0; i < chips.length; i++) {
      out.push('<span class="chip"><span class="chip-key">' + esc(chips[i][0]) + '</span>' + esc(chips[i][1]) + '</span>');
    }
    out.push('</div>');
    return out.join('');
  }

  function rationaleList(rationale) {
    var arr = Array.isArray(rationale) ? rationale : [];
    if (!arr.length) return '';
    var out = ['<ul class="rationale">'];
    for (var i = 0; i < arr.length; i++) out.push('<li>' + esc(arr[i]) + '</li>');
    out.push('</ul>');
    return out.join('');
  }

  function renderRecSingle(res) {
    var rec = res.rec;
    var single = rec.single;
    var text = formatSingle(single.red, single.blue);
    var html = [];
    html.push('<div class="rec-head">');
    html.push('<div><p class="rec-label">' + esc(modeShort(rec.mode || state.mode)) + ' · 2 元单式 · SINGLE</p>');
    html.push('<h3 class="rec-title">6 红 + 1 蓝 参考号码</h3></div>');
    html.push('<div class="rec-head-badges">' + renderModeChip(res) + '<span class="rec-badge">2 元</span></div>');
    html.push('</div>');
    html.push(promoEligHTML('single'));
    html.push(noticeHTML(res));
    html.push(ballsMultiHTML(single.red, [single.blue], 'lg'));
    html.push('<div class="rec-actions">');
    html.push(copyButton(text, '复制号码'));
    html.push('<span class="rec-cost">投入 2 元 · 1 注</span>');
    html.push('</div>');
    html.push(filterChips(rec));
    html.push(candidateChips(rec));
    html.push(rulesShapeLine(rec, 'single'));
    html.push(rationaleList(single.rationale));
    $('recSingle').innerHTML = html.join('');
  }

  function renderRecSeven(res) {
    var rec = res.rec;
    var seven = rec.sevenTwo;
    var combos = normalizeCombos(rec);
    var redText = formatRed(seven.red);
    var blueText = formatRed(seven.blue);
    var allText = [];
    for (var i = 0; i < combos.length; i++) allText.push(formatSingle(combos[i].red, combos[i].blue));

    var html = [];
    html.push('<div class="rec-head">');
    html.push('<div><p class="rec-label">' + esc(modeShort(rec.mode || state.mode)) + ' · 28 元复式 · 7+2</p>');
    html.push('<h3 class="rec-title">7 红 + 2 蓝 复式参考</h3></div>');
    html.push('<div class="rec-head-badges">' + renderModeChip(res) + '<span class="rec-badge rec-badge--gold">28 元</span></div>');
    html.push('</div>');
    html.push(promoEligHTML('sevenTwo'));
    html.push(ballsMultiHTML(seven.red, seven.blue, 'md'));
    html.push('<div class="rec-actions rec-actions--wrap">');
    html.push(copyButton(redText, '复制红球', 'btn-ghost'));
    html.push(copyButton(blueText, '复制蓝球', 'btn-ghost'));
    html.push(copyButton(allText.join(NL), '复制全部 ' + combos.length + ' 注', 'btn-primary'));
    html.push('</div>');
    html.push('<p class="rec-cost">' + combos.length + ' 注 × 2 元 = <b>' + (combos.length * 2) + ' 元</b></p>');
    html.push(candidateChips(rec));
    html.push(rulesShapeLine(rec, 'sevenTwo'));
    html.push(rationaleList(seven.rationale));

    if (combos.length) {
      html.push('<details class="combos"><summary>查看 ' + combos.length + ' 注明细</summary><ol class="combo-list">');
      for (var j = 0; j < combos.length; j++) {
        html.push('<li><span class="combo-issue">' + pad2(j + 1) + '</span><span class="combo-nums">' + formatSingle(combos[j].red, combos[j].blue) + '</span></li>');
      }
      html.push('</ol></details>');
    }
    $('recSeven').innerHTML = html.join('');
  }

  function renderRecFoot(res) {
    var html = [];
    html.push('<p class="rec-foot-note"><b>风险提示</b>' + esc(res.rec.disclaimer || '推荐号码由统计模型生成，仅供研究娱乐，不构成投注建议。') + ' 彩票为独立随机事件，任何号码组合中奖概率相同。</p>');
    if ((state.mode === 'user-v1' || state.mode === 'user-v2') && res.rec) {
      html.push('<p class="rec-foot-engine">规则模式：' + esc(modeTitle(state.mode)) + ' · 号码来源 ' + esc(modeSourceLabel(res.source)) + ' · 候选组合 ' + (res.rec.candidateCount != null ? fmtInt(res.rec.candidateCount) + ' 组' : '—') + '。三模式并排回放见「规则模式」板块。</p>');
    }
    if (state.mode === 'engine' && res.source === 'engine' && state.rec && state.rec.hitStats) {
      var hs = state.rec.hitStats;
      var parts = [];
      if (isNum(hs.redHitAvg)) parts.push('平均红球命中 ' + hs.redHitAvg.toFixed(2));
      if (isNum(hs.blueHitRate)) parts.push('蓝球命中率 ' + fmtPct(hs.blueHitRate * 100, 2));
      if (isNum(hs.nBacktest)) parts.push('回测 ' + hs.nBacktest + ' 期');
      if (parts.length) html.push('<p class="rec-foot-engine">引擎回测：' + esc(parts.join(' · ')) + '（样本外结果见「推荐命中追踪」）。</p>');
    }
    $('recFoot').innerHTML = html.join('');
  }

  // ================================================================
  // 十补、规则模式板块：三模式定义 + 最近 20 期并排回放 + 回测汇总
  // ================================================================
  function modeDefsHTML() {
    var out = ['<div class="mode-def-grid">'];
    for (var i = 0; i < MODE_ORDER.length; i++) {
      var mode = MODE_ORDER[i];
      var meta = MODE_META[mode];
      out.push('<article class="card mode-def">');
      out.push('<p class="mode-def-kicker">MODE ' + (i + 1) + '</p>');
      out.push('<h3>' + esc(meta.title) + '</h3>');
      out.push('<p class="mode-def-desc">' + esc(meta.desc) + '</p>');
      if (mode !== 'engine') {
        out.push('<ul class="mode-def-rules">');
        var list = RULES_META[mode];
        for (var j = 0; j < list.length; j++) {
          out.push('<li><b>' + esc(list[j].id) + '</b><span>' + esc(list[j].title) + '</span></li>');
        }
        out.push('</ul>');
        out.push('<p class="mode-def-foot">候选集由 C(33,6)=1,107,568 组机械筛选，确定性选注。</p>');
      } else {
        out.push('<p class="mode-def-foot">含 data/reco-override.json 种子覆盖：第 2026131 期已按用户要求重摇，页面展示与归档一致。</p>');
      }
      out.push('</article>');
    }
    out.push('</div>');
    return out.join('');
  }

  /** 固定种子随机基准（与 Lead 校验脚本同款 LCG，确保可复现） */
  function randomRecForIndex(index) {
    var seed = 12345 + index;
    function rnd() { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; }
    var seen = {}, reds = [];
    while (reds.length < 6) {
      var v = 1 + Math.floor(rnd() * 33);
      if (!seen[v]) { seen[v] = 1; reds.push(v); }
    }
    reds.sort(function (a, b) { return a - b; });
    var blue = 1 + Math.floor(rnd() * 16);
    return { red: reds, blue: blue, text: formatSingle(reds, blue), mode: 'random' };
  }

  function computeRulesRow(list, index) {
    var draw = list[index];
    var row = {
      issue: draw.issue,
      date: draw.date,
      week: draw.week,
      actual: { red: draw.red.slice(), blue: draw.blue },
      modes: {},
      sources: {},
      random: null
    };
    for (var m = 0; m < MODE_ORDER.length; m++) {
      var mode = MODE_ORDER[m];
      var got = getModeRecForIssue(mode, list, index);
      if (got && got.rec) {
        var stl = settleSingle(got.rec.single.red, got.rec.single.blue, draw);
        row.modes[mode] = { hits: stl.hits, blueHit: stl.blueHit, level: stl.level, payout: stl.payout, invest: 2, source: got.source, rec: got.rec };
        row.sources[mode] = got.source;
      } else {
        row.modes[mode] = null;
        row.sources[mode] = got ? got.source : 'missing';
      }
    }
    var rnd = randomRecForIndex(index);
    var rst = settleSingle(rnd.red, rnd.blue, draw);
    row.random = { hits: rst.hits, blueHit: rst.blueHit, level: rst.level, payout: rst.payout, invest: 2, source: 'random', rec: rnd };
    return row;
  }

  function summarizeRulesRows(rows) {
    var keys = MODE_ORDER.concat(['random']);
    var out = [];
    for (var k = 0; k < keys.length; k++) {
      var mode = keys[k];
      var sum = { n: 0, hits: 0, blue: 0, prize: 0, payout: 0, missing: 0, archive: 0, recomputed: 0 };
      for (var i = 0; i < rows.length; i++) {
        var cell = mode === 'random' ? rows[i].random : (rows[i].modes ? rows[i].modes[mode] : null);
        if (!cell) { sum.missing++; continue; }
        sum.n++;
        sum.hits += cell.hits;
        sum.blue += cell.blueHit ? 1 : 0;
        sum.prize += cell.level ? 1 : 0;
        sum.payout += cell.payout;
        if (cell.source === 'archive') sum.archive++;
        else if (cell.source !== 'random') sum.recomputed++;
      }
      out.push({
        mode: mode,
        label: mode === 'random' ? '随机基准' : modeTitle(mode),
        n: sum.n,
        missing: sum.missing,
        avgRed: sum.n ? sum.hits / sum.n : 0,
        blueRate: sum.n ? sum.blue / sum.n * 100 : 0,
        prizeCount: sum.prize,
        payout: sum.payout,
        invest: sum.n * 2,
        returnRate: sum.n ? sum.payout / (sum.n * 2) * 100 : 0,
        archive: sum.archive,
        recomputed: sum.recomputed
      });
    }
    return out;
  }

  function rulesCellHTML(cell) {
    if (!cell) return '<td class="rules-cell"><span class="muted">—</span></td>';
    var cls = 'rules-cell';
    if (cell.level >= 3) cls += ' rules-cell--high';
    else if (cell.level > 0) cls += ' rules-cell--prize';
    var src = '';
    if (cell.source && cell.source !== 'archive' && cell.source !== 'random') src = '<i class="rules-recalc" title="该期无归档，按算法重算">重算</i>';
    return '<td class="' + cls + '">' +
      '<b class="rules-hits">' + cell.hits + '</b><span class="rules-den">/6</span>' +
      (cell.blueHit ? '<em class="rules-blue">蓝</em>' : '') +
      (cell.level ? '<span class="rules-level">' + esc(levelName(cell.level)) + '</span>' : '') +
      src + '</td>';
  }

  function rulesTableHTML(rows) {
    var html = [];
    html.push('<div class="card rules-card">');
    html.push('<div class="rules-head"><div><p class="rec-label">20 期并排回放 · SINGLE（2 元）</p><h3>引擎 / 用户规则 v1 / v2 / 随机基准</h3></div>');
    html.push('<span class="pill pill--ok"><i class="dot"></i>最近 ' + rows.length + ' 期</span></div>');
    html.push('<p class="rules-desc">每期只用该期之前的开奖数据生成推荐，再与该期真实开奖结算；号码优先取已发布归档（保证发布号 = 结算号），缺失时用对应引擎重算。单元格为红球命中数，<em class="rules-blue-inline">蓝</em> 表示蓝球命中，中奖单元格按奖级高亮。</p>');
    html.push('<div class="table-scroll"><table class="rules-table"><thead><tr>');
    html.push('<th scope="col">期号</th><th scope="col">开奖号码</th>');
    for (var m = 0; m < MODE_ORDER.length; m++) html.push('<th scope="col">' + esc(MODE_META[MODE_ORDER[m]].title) + '</th>');
    html.push('<th scope="col">随机基准</th>');
    html.push('</tr></thead><tbody>');
    for (var i = rows.length - 1; i >= 0; i--) {
      var row = rows[i];
      html.push('<tr>');
      html.push('<td class="mono">' + esc(row.issue) + '<span class="cell-sub">' + esc(row.date) + ' ' + esc(row.week ? '周' + row.week : '') + '</span></td>');
      html.push('<td>' + miniBalls(row.actual.red, row.actual.blue) + '</td>');
      for (m = 0; m < MODE_ORDER.length; m++) html.push(rulesCellHTML(row.modes[MODE_ORDER[m]]));
      html.push(rulesCellHTML(row.random));
      html.push('</tr>');
    }
    html.push('</tbody></table></div>');
    html.push('<p class="chart-foot">单期命中波动极大，20 期样本不足以判断模式优劣；所有模式与随机基准的差异都在抽样误差范围内。完整回测与规则推导见报告。</p>');
    html.push('</div>');
    return html.join('');
  }

  function pickMetric(obj, names) {
    if (!obj || typeof obj !== 'object') return null;
    for (var i = 0; i < names.length; i++) {
      if (isNum(obj[names[i]])) return obj[names[i]];
    }
    return null;
  }

  /** 解析分析员归档的 300 期回测 window.__RULE_BT__（结构可能有 modes/results/variants 包装） */
  function normalizeRuleBacktest(bt) {
    if (!bt || typeof bt !== 'object') return null;
    var container = bt.modes || bt.results || bt.variants || bt.backtest || bt.items || bt;
    var keys = MODE_ORDER.concat(['random']);
    var rows = [];
    var found = 0;
    for (var i = 0; i < keys.length; i++) {
      var mode = keys[i];
      var label = mode === 'random' ? '随机基准' : modeTitle(mode);
      var rec = null;
      if (Array.isArray(container)) {
        for (var j = 0; j < container.length; j++) {
          var it = container[j];
          var key = it && (it.mode || it.variant || it.id || it.name || it.key);
          if (key && String(key) === mode) { rec = it; break; }
        }
      } else if (container && typeof container === 'object') {
        rec = container[mode] || container[label] || null;
      }
      if (!rec || typeof rec !== 'object') {
        rows.push({ mode: mode, label: label, avgRed: null, blueRate: null, prizeCount: null, returnRate: null });
        continue;
      }
      found++;
      var strict = (rec.strict && typeof rec.strict === 'object') ? rec.strict : null;
      function metricsOf(node) {
        var core = (node.single && typeof node.single === 'object') ? node.single : node;
        var avgRed = pickMetric(core, ['avgRedHits', 'avgRed', 'redHitsAvg', 'redAvg', 'avg_red']);
        var blueRaw = pickMetric(core, ['blueHitRatePct', 'blueHitRate', 'blueRate', 'blueHitPct']);
        var prize = pickMetric(core, ['anyPrizeCount', 'prizeCount', 'wins', 'anyPrize', 'prizeWins']);
        var retRaw = pickMetric(core, ['returnRatePct', 'returnRate', 'roiPct', 'payoutRatePct']);
        return {
          avgRed: avgRed,
          blueRate: blueRaw == null ? null : (blueRaw <= 1 ? blueRaw * 100 : blueRaw),
          prizeCount: prize == null ? null : Math.round(prize),
          returnRate: retRaw == null ? null : (retRaw <= 1 ? retRaw * 100 : retRaw),
          n: pickMetric(core, ['n', 'periods', 'count', 'window'])
        };
      }
      var strictM = strict ? metricsOf(strict) : null;
      var actualM = metricsOf(rec);
      var useM = strictM && strictM.avgRed != null ? strictM : actualM;
      var coverage = isNum(rec.strictCoverage) ? rec.strictCoverage : null;
      rows.push({
        mode: mode,
        label: label,
        avgRed: useM.avgRed,
        blueRate: useM.blueRate,
        prizeCount: useM.prizeCount,
        returnRate: useM.returnRate,
        n: useM.n,
        strict: !!strictM,
        actualAvgRed: actualM.avgRed,
        coverage: coverage,
        fallbacks: rec.fallbackCounts || null
      });
    }
    if (!found) return null;
    var n = pickMetric(bt, ['n', 'periods', 'window', 'count']);
    if (n == null) {
      for (var k = 0; k < rows.length; k++) { if (rows[k].n) { n = rows[k].n; break; } }
    }
    return {
      n: n,
      generatedAt: bt.generatedAt || bt.updatedAt || bt.time || '',
      rows: rows,
      strictCoverage: bt.strictCoverage || null,
      fallbackCounts: bt.fallbackCounts || null,
      raw: bt
    };
  }

  function fmtCoverageValue(v) {
    if (v == null) return '';
    if (isNum(v)) return (v <= 1 ? (v * 100).toFixed(2) : v.toFixed(2)) + '%';
    if (typeof v === 'object') {
      var covered = pickMetric(v, ['covered', 'hit', 'ok', 'pass', 'count']);
      var total = pickMetric(v, ['total', 'n', 'periods', 'all']);
      if (covered != null && total != null && total > 0) return covered + ' / ' + total + '（' + (covered / total * 100).toFixed(1) + '%）';
      var pct = pickMetric(v, ['pct', 'rate', 'percent']);
      if (pct != null) return (pct <= 1 ? pct * 100 : pct).toFixed(2) + '%';
    }
    try { return JSON.stringify(v); } catch (e) { return String(v); }
  }

  function ruleBtNotesHTML(bt) {
    var parts = [];
    var cov = bt.strictCoverage;
    if (cov && typeof cov === 'object') {
      var covParts = [];
      for (var k in cov) if (Object.prototype.hasOwnProperty.call(cov, k)) covParts.push(k + ' ' + fmtCoverageValue(cov[k]));
      if (covParts.length) parts.push('严格规则覆盖：' + covParts.join('；'));
    } else if (cov != null) {
      var cv = fmtCoverageValue(cov);
      if (cv) parts.push('严格规则覆盖：' + cv);
    }
    var fb = bt.fallbackCounts;
    if (fb && typeof fb === 'object') {
      var fbParts = [];
      for (var k2 in fb) if (Object.prototype.hasOwnProperty.call(fb, k2)) {
        var fv = fb[k2];
        if (isNum(fv)) fbParts.push(k2 + ' ' + fv + ' 期');
        else if (fv && typeof fv === 'object') {
          var sub = [];
          for (var k3 in fv) if (Object.prototype.hasOwnProperty.call(fv, k3)) sub.push(k3 + ' ' + fv[k3]);
          fbParts.push(k2 + '（' + sub.join('、') + '）');
        } else fbParts.push(k2 + ' ' + String(fv));
      }
      if (fbParts.length) parts.push('放宽期次：' + fbParts.join('；'));
    }
    return parts;
  }

  function fmtBtCoverageCell(row, total) {
    var parts = [];
    if (isNum(row.coverage)) parts.push(row.coverage + ' / ' + (total || '—'));
    else if (row.fallbacks && isNum(row.fallbacks.strict)) parts.push(row.fallbacks.strict + ' / ' + (total || '—'));
    if (row.fallbacks && typeof row.fallbacks === 'object') {
      var fb = [];
      for (var k in row.fallbacks) {
        if (!Object.prototype.hasOwnProperty.call(row.fallbacks, k)) continue;
        if (k === 'strict') continue;
        if (isNum(row.fallbacks[k])) fb.push(k + ' ' + row.fallbacks[k]);
      }
      if (fb.length) parts.push('放宽 ' + fb.join('、'));
    }
    return parts.length ? parts.join('；') : '—';
  }

  function ruleBtSummaryHTML(bt) {
    var html = [];
    html.push('<div class="card rules-summary-card">');
    html.push('<div class="rules-head"><div><p class="rec-label">回测汇总 · BACKTEST</p><h3>三模式 ' + (bt.n || '') + ' 期回测（单式 2 元 / 期）</h3></div>');
    html.push('<span class="pill pill--ok"><i class="dot"></i>回测 ' + (bt.n || '—') + ' 期' + (bt.generatedAt ? ' · 生成 ' + esc(fmtDateTime(bt.generatedAt)) : '') + '</span></div>');
    html.push('<div class="table-scroll"><table class="rules-summary-table"><thead><tr>');
    html.push('<th scope="col">模式</th><th scope="col" class="num">平均红球命中</th><th scope="col" class="num">蓝球命中率</th><th scope="col" class="num">中奖次数</th><th scope="col" class="num">返奖率</th><th scope="col">严格覆盖 / 放宽</th>');
    html.push('</tr></thead><tbody>');
    var total = bt.n || (bt.raw && bt.raw.n) || null;
    var strictNotes = [];
    for (var i = 0; i < bt.rows.length; i++) {
      var r = bt.rows[i];
      html.push('<tr class="' + (r.mode === 'random' ? 'rules-summary-row--random' : '') + '">');
      html.push('<td><b>' + esc(r.label) + '</b></td>');
      html.push('<td class="num mono">' + (r.avgRed != null ? r.avgRed.toFixed(3) : '—') + '</td>');
      html.push('<td class="num mono">' + (r.blueRate != null ? fmtPct(r.blueRate, 2) : '—') + '</td>');
      html.push('<td class="num mono">' + (r.prizeCount != null ? r.prizeCount + ' 次' : '—') + '</td>');
      html.push('<td class="num mono">' + (r.returnRate != null ? fmtPct(r.returnRate, 2) : '—') + '</td>');
      html.push('<td class="muted">' + fmtBtCoverageCell(r, total) + '</td>');
      html.push('</tr>');
      if (r.strict && r.actualAvgRed != null && r.avgRed != null && Math.abs(r.actualAvgRed - r.avgRed) > 0.0005) {
        strictNotes.push(r.label + '：含放宽期次的实际平均红球 ' + r.actualAvgRed.toFixed(3) + '，严格口径 ' + r.avgRed.toFixed(3));
      }
    }
    html.push('</tbody></table></div>');
    for (var k = 0; k < strictNotes.length; k++) html.push('<p class="chart-foot">' + esc(strictNotes[k]) + '（表格主数值采用严格口径）</p>');
    var notes = ruleBtNotesHTML(bt);
    for (var j = 0; j < notes.length; j++) html.push('<p class="chart-foot">' + esc(notes[j]) + '</p>');
    if (bt.raw && bt.raw.also1000 && isNum(bt.raw.also1000.n)) html.push('<p class="chart-foot">归档另含 ' + bt.raw.also1000.n + ' 期口径回测（本表展示 ' + (bt.n || bt.raw.n || '—') + ' 期）。</p>');
    html.push('<p class="chart-foot">数据来源：data/rules-backtest.js（window.__RULE_BT__，分析员归档）。口径：单式 2 元/期、固定奖金；随机基准为固定种子；页面只读，不在前端重算 300 期。</p>');
    html.push('</div>');
    return html.join('');
  }

  function rulesSummaryHTML(data) {
    var bt = normalizeRuleBacktest(window.__RULE_BT__);
    if (bt) return ruleBtSummaryHTML(bt);
    if (!data || !data.length) return '';
    var html = [];
    html.push('<div class="card rules-summary-card">');
    html.push('<div class="rules-head"><div><p class="rec-label">回测汇总 · REPLAY SUMMARY</p><h3>最近 ' + data[0].n + ' 期单式回放（2 元 / 期）</h3></div></div>');
    html.push('<div class="table-scroll"><table class="rules-summary-table"><thead><tr>');
    html.push('<th scope="col">模式</th><th scope="col" class="num">平均红球命中</th><th scope="col" class="num">蓝球命中率</th><th scope="col" class="num">中奖次数</th><th scope="col" class="num">返奖率</th><th scope="col">数据来源</th>');
    html.push('</tr></thead><tbody>');
    for (var i = 0; i < data.length; i++) {
      var d = data[i];
      var cls = d.mode === 'random' ? 'rules-summary-row--random' : '';
      html.push('<tr class="' + cls + '">');
      html.push('<td><b>' + esc(d.label) + '</b></td>');
      html.push('<td class="num mono">' + d.avgRed.toFixed(3) + '</td>');
      html.push('<td class="num mono">' + fmtPct(d.blueRate, 2) + '</td>');
      html.push('<td class="num mono">' + d.prizeCount + ' 次</td>');
      html.push('<td class="num mono">' + fmtPct(d.returnRate, 2) + '</td>');
      html.push('<td class="muted">' + (d.mode === 'random' ? '固定种子 LCG' : ('归档 ' + d.archive + ' 期' + (d.recomputed ? ' / 重算 ' + d.recomputed + ' 期' : '') + (d.missing ? ' / 缺失 ' + d.missing + ' 期' : ''))) + '</td>');
      html.push('</tr>');
    }
    html.push('</tbody></table></div>');
    html.push('<p class="chart-foot">口径：单式 2 元/期，中奖回报按各期官方单注奖金结算；随机基准为固定种子随机选号。样本仅 ' + data[0].n + ' 期，排名波动不具统计显著性。300 期固定奖金口径（契约验收基准：引擎 1.123 / v1 1.093 / v2 0.913 / 随机 1.117）见 reports/rule-engine.md。</p>');
    html.push('</div>');
    return html.join('');
  }

  function rulesCacheKey(list) {
    var periods = window.__PERIODS__ || {};
    var rulesEngine = window.SSQRules || {};
    var engine = getEngine() || {};
    var bt = window.__RULE_BT__ || {};
    return [list.length, list[list.length - 1] ? list[list.length - 1].issue : '', periods.generatedAt || '', rulesEngine.VERSION || '', engine.VERSION || '', bt.generatedAt || ''].join('|');
  }

  function renderRulesMode(list) {
    var defs = $('rulesDefs');
    if (defs && defs.getAttribute('data-built') !== '1') {
      defs.innerHTML = modeDefsHTML();
      defs.setAttribute('data-built', '1');
    }
    var panel = $('rulesReplayPanel');
    var summary = $('rulesSummary');
    if (!panel) return;
    var key = rulesCacheKey(list);
    if (state.rulesCacheKey === key && state.rulesRows) {
      panel.innerHTML = rulesTableHTML(state.rulesRows);
      summary.innerHTML = rulesSummaryHTML(state.rulesSummaryData);
      return;
    }
    var n = list.length;
    var windowN = Math.min(20, Math.max(0, n - 60));
    if (windowN <= 0) {
      panel.innerHTML = '<div class="card rules-card"><p class="muted">历史数据不足，暂时无法回放。</p></div>';
      summary.innerHTML = '';
      return;
    }
    var start = n - windowN;
    var idx = start;
    var rows = [];
    panel.innerHTML = '<div class="card rules-card"><div class="rules-head"><div><p class="rec-label">20 期并排回放 · SINGLE</p><h3>正在逐期计算…</h3></div></div><p class="panel-loading" id="rulesProgress">0 / ' + windowN + '</p><div class="rules-progress"><i id="rulesBar"></i></div></div>';
    summary.innerHTML = '';
    function step() {
      try {
        rows.push(computeRulesRow(list, idx));
      } catch (e) {
        rows.push({ issue: list[idx].issue, date: list[idx].date, week: list[idx].week, actual: { red: [], blue: 0 }, modes: {}, random: null, error: String((e && e.message) || e) });
      }
      idx++;
      var prog = $('rulesProgress');
      if (prog) prog.textContent = '正在逐期回放… ' + (idx - start) + ' / ' + windowN;
      var bar = $('rulesBar');
      if (bar) bar.style.width = Math.round((idx - start) / windowN * 100) + '%';
      if (idx < n) { setTimeout(step, 0); return; }
      state.rulesRows = rows;
      state.rulesSummaryData = summarizeRulesRows(rows);
      state.rulesCacheKey = key;
      panel.innerHTML = rulesTableHTML(rows);
      summary.innerHTML = rulesSummaryHTML(state.rulesSummaryData);
    }
    setTimeout(step, 30);
  }

  /** 规则引擎晚于本页完成时重试加载 */
  function loadRulesEngine(force) {
    if (!force && window.SSQRules) return;
    if (state.rulesTries > 12) return;
    state.rulesTries++;
    var script = document.createElement('script');
    script.src = 'assets/rule-engine.js?t=' + Date.now();
    script.async = true;
    script.onload = function () {
      if (!window.SSQRules) return;
      var list = getDraws();
      if (!list.length) return;
      var stats = computeLocalStats(list);
      safe('推荐', function () { renderRecommendation(list, stats); });
      safe('规则模式', function () { state.rulesCacheKey = ''; renderRulesMode(list); });
      toast('规则引擎已加载，规则模式已更新', 'ok');
    };
    script.onerror = function () { /* 尚未生成，静默等待 */ };
    document.head.appendChild(script);
  }

  // ================================================================
  // 十一、推荐命中追踪（最近 20 期逐期样本外回放）
  // ================================================================
  function renderHitTrack(list) {
    var panel = $('hitTrackPanel');
    if (!panel) return;
    panel.innerHTML = '<p class="panel-loading">正在逐期回放最近 20 期（每期只用当期之前的数据生成推荐）…</p>';
    setTimeout(function () {
      var result;
      try {
        result = computeHitTrack(list, 20);
      } catch (e) {
        panel.innerHTML = '<p class="muted">回放计算失败：' + esc(e && e.message ? e.message : e) + '</p>';
        return;
      }
      state.hit = result;
      panel.innerHTML = hitTrackHTML(result);
    }, 30);
  }

  function hitTrackHTML(result) {
    if (!result.rows.length) {
      return '<p class="muted">历史数据不足，暂时无法回放。</p>';
    }
    var sourceLabel = result.source === 'engine' ? '引擎逐期计算' : (result.source === 'mixed' ? '引擎 + 本地兜底' : '本地兜底评分');
    var html = [];
    html.push('<div class="hit-head">');
    html.push('<div><p class="rec-label">OUT-OF-SAMPLE · 样本外回放</p><h3 class="rec-title">最近 ' + result.n + ' 期推荐命中</h3></div>');
    html.push('<span class="pill ' + (result.source === 'engine' ? 'pill--ok' : 'pill--warn') + '"><i class="dot"></i>' + esc(sourceLabel) + '</span>');
    html.push('</div>');
    html.push('<p class="hit-desc">逐期只用 <b>该期之前</b> 的开奖数据调用推荐函数，再与真实开奖比对，避免未来函数。单期回报按该期实际公布的单注奖金计算。</p>');

    html.push('<div class="table-scroll"><table class="hit-table"><thead><tr>');
    html.push('<th scope="col">期号</th><th scope="col">推荐单式</th><th scope="col">实际开奖</th>');
    html.push('<th scope="col" class="num">红球命中</th><th scope="col" class="num">蓝球</th><th scope="col">中奖等级</th>');
    html.push('<th scope="col" class="num">2 元回报</th><th scope="col" class="num">7+2 红球命中</th>');
    html.push('</tr></thead><tbody>');
    for (var i = 0; i < result.rows.length; i++) {
      var r = result.rows[i];
      html.push('<tr>');
      html.push('<td class="mono">' + esc(r.issue) + '</td>');
      html.push('<td>' + miniBalls(r.recRed, r.recBlue) + '</td>');
      html.push('<td>' + miniBalls(r.actualRed, r.actualBlue) + '</td>');
      html.push('<td class="num"><b class="' + (r.redHits >= 3 ? 'hit-good' : '') + '">' + r.redHits + '</b><span class="muted">/6</span></td>');
      html.push('<td class="num">' + (r.blueHit ? '<span class="tag-ok">命中</span>' : '<span class="muted">未中</span>') + '</td>');
      html.push('<td>' + (r.level ? '<span class="level-tag level-tag--' + r.level + '">' + esc(r.levelName) + '</span>' : '<span class="muted">未中奖</span>') + '</td>');
      html.push('<td class="num mono">' + (r.payout ? formatYuan(r.payout) : '—') + '</td>');
      html.push('<td class="num"><b class="' + (r.sevenRedHits >= 3 ? 'hit-good' : '') + '">' + r.sevenRedHits + '</b><span class="muted">/7</span></td>');
      html.push('</tr>');
    }
    html.push('</tbody></table></div>');

    html.push('<div class="hit-kpis">');
    html.push('<div class="hit-kpi"><span>单式总投入</span><b>' + fmtInt(result.invest) + ' 元</b><em>' + result.n + ' 期 × 2 元</em></div>');
    html.push('<div class="hit-kpi"><span>单式总回报</span><b>' + formatYuanZero(result.payout) + '</b><em>ROI ' + fmtSignedPct(result.roi * 100) + '</em></div>');
    html.push('<div class="hit-kpi"><span>平均红球命中</span><b>' + result.avgRedHits.toFixed(2) + ' 个/期</b><em>随机期望 ' + result.randomRedExpect.toFixed(2) + '</em></div>');
    html.push('<div class="hit-kpi"><span>蓝球命中</span><b>' + result.blueHits + ' / ' + result.n + '</b><em>随机期望 ' + (result.n / 16).toFixed(2) + ' 期 (6.25%)</em></div>');
    html.push('<div class="hit-kpi"><span>7+2 红球命中</span><b>' + result.avgSevenRedHits.toFixed(2) + ' 个/期</b><em>随机期望 ' + result.randomSevenRedExpect.toFixed(2) + ' · 7+2 总投入 ' + fmtInt(result.invest7) + ' 元 / 回报 ' + formatYuanZero(result.payout7) + '</em></div>');
    html.push('</div>');
    html.push('<p class="hit-note">样本仅 ' + result.n + ' 期，命中数波动完全可能来自随机；单期回报受浮动奖（一、二等奖）影响极大，短期 ROI 不代表长期收益。其中 ' + (result.usedPublished || 0) + ' 期使用当期实际发布的号码结算，其余为同一引擎按"仅用该期前数据"回放重算。长期期望见「概率与期望值」。</p>');
    return html.join('');
  }

  function formatYuan(v) {
    if (!isNum(v) || v <= 0) return '—';
    if (v >= 1e8) return (v / 1e8).toFixed(2) + ' 亿';
    if (v >= 1e4) return (v / 1e4).toFixed(2) + ' 万';
    return fmtInt(v) + ' 元';
  }
  function formatYuanZero(v) {
    if (!isNum(v) || v <= 0) return '0 元';
    return formatYuan(v);
  }
  function fmtSignedPct(p) {
    if (!isNum(p)) return '—';
    return (p >= 0 ? '+' : '') + p.toFixed(1) + '%';
  }

  // ================================================================
  // 十二、开奖数据表（筛选 / 搜索）
  // ================================================================
  function renderYearOptions(list) {
    var sel = $('yearFilter');
    if (!sel) return;
    var years = {}, i;
    for (i = 0; i < list.length; i++) years[String(list[i].issue).slice(0, 4)] = 1;
    var arr = [];
    for (var y in years) if (Object.prototype.hasOwnProperty.call(years, y)) arr.push(y);
    arr.sort(function (a, b) { return b - a; });
    var html = ['<option value="">全部年份</option>'];
    for (i = 0; i < arr.length; i++) html.push('<option value="' + esc(arr[i]) + '">' + esc(arr[i]) + ' 年</option>');
    sel.innerHTML = html.join('');
    sel.value = state.table.year || '';
  }

  function drawRowHTML(d, isLatest) {
    var sum = 0, mn = 99, mx = -1, odd = 0;
    for (var i = 0; i < d.red.length; i++) {
      var v = d.red[i];
      sum += v;
      if (v < mn) mn = v;
      if (v > mx) mx = v;
      if (v % 2 === 1) odd++;
    }
    var p1w = prizeWins(d, 1), p1m = prizeMoney(d, 1);
    var html = [];
    html.push('<tr' + (isLatest ? ' class="is-latest"' : '') + '>');
    html.push('<td class="mono">' + esc(d.issue) + '</td>');
    html.push('<td class="mono">' + esc(d.date) + '<span class="cell-sub">' + esc(d.week ? '周' + d.week : dayCn(d.date)) + '</span></td>');
    html.push('<td>' + miniBalls(d.red, null) + '</td>');
    html.push('<td><span class="mini-ball mini-ball--blue">' + pad2(d.blue) + '</span></td>');
    html.push('<td class="num mono">' + sum + '</td>');
    html.push('<td class="num mono">' + (mx - mn) + '</td>');
    html.push('<td class="mono">' + odd + ':' + (6 - odd) + '</td>');
    html.push('<td class="num mono">' + (p1w ? '<span title="单注 ' + esc(fmtWan(p1m)) + '">' + p1w + ' 注</span>' : '—') + '</td>');
    html.push('</tr>');
    return html.join('');
  }

  function applyTableFilter() {
    var list = getDraws();
    var year = state.table.year;
    var q = (state.table.q || '').trim();
    var matched = [];
    for (var i = list.length - 1; i >= 0; i--) {
      var d = list[i];
      if (year && String(d.issue).slice(0, 4) !== year) continue;
      if (q) {
        var hay = [d.issue, d.date, formatRed(d.red), pad2(d.blue)].join(' ');
        if (hay.indexOf(q) === -1) continue;
      }
      matched.push(d);
    }
    var limit = (year || q) ? 300 : 100;
    var shown = matched.slice(0, limit);
    var html = [];
    for (var j = 0; j < shown.length; j++) {
      html.push(drawRowHTML(shown[j], j === 0 && !q && !year));
    }
    $('drawTableBody').innerHTML = html.join('') || '<tr><td colspan="8" class="empty-cell">没有匹配的开奖数据，请调整年份或搜索词。</td></tr>';
    var meta;
    if (!year && !q) {
      meta = '最近 ' + shown.length + ' 期 / 共 ' + list.length + ' 期';
    } else {
      meta = '匹配 ' + matched.length + ' 期，显示 ' + shown.length + ' 条' + (matched.length > shown.length ? '（最多 300 条）' : '');
    }
    $('tableMeta').textContent = meta;
  }

  function setupTable(list) {
    renderYearOptions(list);
    applyTableFilter();
  }


  // ================================================================
  // 十三、图表渲染
  // ================================================================
  function cardHead(title, sub) {
    return '<div class="chart-head"><h3>' + esc(title) + '</h3>' + (sub ? '<p>' + esc(sub) + '</p>' : '') + '</div>';
  }

  function currentTheme() {
    if (typeof document === 'undefined') return 'dark';
    return document.documentElement.getAttribute('data-theme') === 'light' ? 'light' : 'dark';
  }

  /** 热力格配色：随主题变化，浅色主题用较浅底色 + 深色字 */
  function heatStyle(t, kind) {
    var light = currentTheme() === 'light';
    var hue = kind === 'blue' ? 217 : 354;
    var sat = kind === 'blue' ? 74 : 68;
    var l = light ? (95 - 33 * t) : (17 + 30 * t);
    return 'background:hsl(' + hue + ',' + sat + '%,' + l + '%)';
  }
  function heatText(t) {
    if (currentTheme() === 'light') return 'color:#221016';
    return 'color:#fff';
  }

  function heatGridHTML(cells, kind, aria) {
    var max = 0, min = Infinity, i;
    for (i = 0; i < cells.length; i++) {
      if (cells[i].value > max) max = cells[i].value;
      if (cells[i].value < min) min = cells[i].value;
    }
    if (!isFinite(min)) min = 0;
    var out = ['<div class="heat-grid heat-grid--' + kind + '" role="img" aria-label="' + esc(aria || '热力格') + '">'];
    for (i = 0; i < cells.length; i++) {
      var t = max > min ? (cells[i].value - min) / (max - min) : 0.5;
      out.push('<div class="heat-cell" style="' + heatStyle(t, kind) + ';' + heatText(t) + '" title="' + esc(cells[i].title || '') + '">');
      out.push('<b>' + esc(cells[i].label) + '</b><span>' + esc(cells[i].value) + '</span>');
      out.push('</div>');
    }
    out.push('</div>');
    return out.join('');
  }

  function heatLegendHTML(kind) {
    var stops = [];
    for (var s = 0; s <= 4; s++) {
      var t = s / 4;
      stops.push(heatStyle(t, kind));
    }
    var bar = '<span class="heat-legend-bar">';
    for (var i = 0; i < stops.length; i++) bar += '<i style="' + stops[i] + '"></i>';
    bar += '</span>';
    return '<div class="heat-legend"><span>低频</span>' + bar + '<span>高频</span></div>';
  }

  function setCard(id, html) {
    var el = $(id);
    if (el) el.innerHTML = html;
  }

  function renderCharts(stats) {
    renderRedHeat(stats);
    renderOmission(stats);
    renderBlueFreq(stats);
    renderSumChart(stats);
    renderOddEven(stats);
    renderZones(stats);
    renderSpan(stats);
    renderYearTrend(stats);
    renderJackpotTrend(stats);
  }

  function renderRedHeat(stats) {
    var cells = [], i;
    for (i = 0; i < stats.redFreq.length; i++) {
      var f = stats.redFreq[i];
      cells.push({
        label: pad2(f.n),
        value: f.all,
        title: '红球 ' + pad2(f.n) + '：全量 ' + f.all + ' 次 · 近30期 ' + f.last30 + ' · 近50期 ' + f.last50 + ' · 近100期 ' + f.last100 + ' · 当前遗漏 ' + f.omission + ' 期'
      });
    }
    var expected = stats.count ? stats.count * 6 / RED_TOTAL : 0;
    var html = [cardHead('红球频次热力格', '33 个红球在 ' + stats.count + ' 期中的出现次数，颜色越深出现越多')];
    html.push(heatGridHTML(cells, 'red', '红球 1 至 33 号出现频次热力格'));
    html.push(heatLegendHTML('red'));
    html.push('<p class="chart-foot">理论均值 ' + expected.toFixed(1) + ' 次（' + stats.count + ' 期 × 6 ÷ 33）。频次差异均在随机波动范围内，不代表"热号"更易开出。</p>');
    setCard('chartRedHeat', html.join(''));
  }

  function renderOmission(stats) {
    var top = stats.redFreq.slice().sort(function (a, b) { return b.omission - a.omission; }).slice(0, 10);
    var items = [];
    for (var i = 0; i < top.length; i++) {
      var f = top[i];
      items.push({
        label: pad2(f.n),
        value: f.omission,
        title: '红球 ' + pad2(f.n) + '：当前遗漏 ' + f.omission + ' 期 · 历史最大 ' + f.maxOmission + ' · 平均间隔 ' + f.avgGap.toFixed(1) + ' 期'
      });
    }
    var html = [cardHead('红球遗漏排行', '当前遗漏 = 距上次开出的期数（前 10 名）')];
    html.push(hBarChart(items, { w: 330, rowH: 24, suffix: ' 期', aria: '红球当前遗漏排行条形图' }));
    html.push('<p class="chart-foot">遗漏只描述过去，不改变下一期概率：每个红球每期被开出的概率恒为 6/33 ≈ 18.18%。</p>');
    setCard('chartOmission', html.join(''));
  }

  function renderBlueFreq(stats) {
    var cells = [], i;
    for (i = 0; i < stats.blueFreq.length; i++) {
      var f = stats.blueFreq[i];
      cells.push({
        label: pad2(f.n),
        value: f.all,
        title: '蓝球 ' + pad2(f.n) + '：全量 ' + f.all + ' 次 · 近30期 ' + f.last30 + ' · 当前遗漏 ' + f.omission + ' 期'
      });
    }
    var expected = stats.count / BLUE_TOTAL;
    var html = [cardHead('蓝球频次', '16 个蓝球的出现次数（理论均值 ' + expected.toFixed(1) + ' 次）')];
    html.push(heatGridHTML(cells, 'blue', '蓝球 1 至 16 号出现频次热力格'));
    html.push(heatLegendHTML('blue'));
    html.push('<p class="chart-foot">蓝球决定六等奖（5 元）是否中奖，单号概率 1/16 = 6.25%。</p>');
    setCard('chartBlueFreq', html.join(''));
  }

  function bucketIndex(hist, value) {
    for (var i = 0; i < hist.length; i++) {
      if (value >= hist[i].from && value <= hist[i].to) return i;
    }
    return value < hist[0].from ? 0 : hist.length - 1;
  }

  function renderSumChart(stats) {
    var hist = stats.sumHist;
    var items = [];
    for (var i = 0; i < hist.length; i++) {
      items.push({ label: hist[i].label, value: hist[i].n, title: '和值 ' + hist[i].label + '：' + hist[i].n + ' 期（' + fmtPct(hist[i].n / stats.count * 100, 1) + '）' });
    }
    var band = {
      from: bucketIndex(hist, stats.sumP16),
      to: bucketIndex(hist, stats.sumP84),
      label: '68% 区间 ' + Math.floor(stats.sumP16) + '—' + Math.ceil(stats.sumP84)
    };
    var html = [cardHead('和值分布', '6 个红球之和，均值 ' + stats.sumMean.toFixed(1) + '，标准差 ' + stats.sumSd.toFixed(1))];
    html.push(vBarChart(items, { w: 640, h: 220, colorClass: 'bar-red', band: band, labelEvery: 2, aria: '红球和值分布直方图' }));
    html.push('<p class="chart-foot">阴影区为 68% 概率区间（约 ' + Math.floor(stats.sumP16) + '—' + Math.ceil(stats.sumP84) + '），' + (stats.sumP84 - stats.sumP16 > 0 ? '落在区间内的历史期数占 68%。' : '') + '和值极端（&lt;60 或 &gt;150）的组合数量极少。</p>');
    setCard('chartSum', html.join(''));
  }

  function renderOddEven(stats) {
    var arr = stats.oddEven;
    var items = [];
    for (var i = 0; i < arr.length; i++) {
      items.push({ label: arr[i].pattern, value: arr[i].n, title: '奇:偶 ' + arr[i].pattern + '：' + arr[i].n + ' 期（' + fmtPct(arr[i].rate * 100, 1) + '）' });
    }
    var best = arr.slice().sort(function (a, b) { return b.n - a.n; })[0];
    var html = [cardHead('奇偶比分布', '红球奇数 : 偶数的组合形态')];
    html.push(vBarChart(items, { w: 340, h: 200, colorClass: 'bar-red', showValues: true, aria: '奇偶比分布柱状图' }));
    html.push('<p class="chart-foot">最常见 ' + esc(best.pattern) + '，' + best.n + ' 期（' + fmtPct(best.rate * 100, 1) + '）。3:3 附近占绝对多数。</p>');
    setCard('chartOddEven', html.join(''));
  }

  function renderZones(stats) {
    var arr = stats.zones;
    var items = [];
    for (var i = 0; i < arr.length; i++) {
      items.push({ label: arr[i].pattern, value: arr[i].n, title: '三区 ' + arr[i].pattern + '：' + arr[i].n + ' 期（' + fmtPct(arr[i].rate * 100, 1) + '）' });
    }
    var html = [cardHead('三区比分布', '一区 1—11 / 二区 12—22 / 三区 23—33')];
    html.push(vBarChart(items, { w: 340, h: 200, colorClass: 'bar-red', aria: '三区比分布柱状图' }));
    html.push('<p class="chart-foot">列出出现最多的 ' + arr.length + ' 种三区形态；均衡分布（2:2:2、3:2:1 等）最常见。</p>');
    setCard('chartZones', html.join(''));
  }

  function renderSpan(stats) {
    var arr = stats.spanHist;
    var items = [];
    for (var i = 0; i < arr.length; i++) {
      items.push({ label: arr[i].label, value: arr[i].n, title: '跨度 ' + arr[i].label + '：' + arr[i].n + ' 期' });
    }
    var html = [cardHead('跨度分布', '最大红球 − 最小红球')];
    html.push(vBarChart(items, { w: 320, h: 200, colorClass: 'bar-red', aria: '红球跨度分布柱状图' }));
    html.push('<p class="chart-foot">平均跨度 ' + stats.spanMean.toFixed(1) + '，历史范围 ' + stats.spanMin + '—' + stats.spanMax + '。</p>');
    setCard('chartSpan', html.join(''));
  }

  function renderYearTrend(stats) {
    var points = [];
    for (var i = 0; i < stats.yearly.length; i++) {
      var y = stats.yearly[i];
      points.push({ label: y.year, value: y.avgSum, display: y.avgSum.toFixed(1) + '（' + y.n + ' 期）' });
    }
    var html = [cardHead('年度出号趋势', '每年平均和值（全部开奖），观察长期是否漂移')];
    if (!points.length) {
      html.push('<p class="muted">暂无年度数据。</p>');
    } else {
      html.push(lineChart(points, { w: 560, h: 230, colorClass: 'line-red', labelEvery: 2, valFmt: function (v) { return v.toFixed(0); }, lastLabel: points[points.length - 1].label + '：' + stats.yearly[stats.yearly.length - 1].avgSum.toFixed(1), aria: '年度平均和值折线图' }));
      html.push('<p class="chart-foot">整体均值 ' + stats.sumMean.toFixed(1) + '。年度均值在随机波动范围内，未见可利用的长期趋势。</p>');
    }
    setCard('chartYear', html.join(''));
  }

  function renderJackpotTrend(stats) {
    var list = stats.jackpot.slice(-100);
    var points = [];
    for (var i = 0; i < list.length; i++) {
      points.push({
        label: String(list[i].issue).slice(4),
        value: list[i].money / 1e4,
        display: fmtWan(list[i].money) + '（' + list[i].wins + ' 注）'
      });
    }
    var html = [cardHead('一等奖单注奖金走势', '最近 ' + points.length + ' 期，单位：万元（受奖池与注数影响）')];
    if (!points.length) {
      html.push('<p class="muted">2011—2012 期次缺少奖金明细，暂无足够数据。</p>');
    } else {
      var vals = [];
      for (var j = 0; j < points.length; j++) vals.push(points[j].value);
      html.push(lineChart(points, { w: 560, h: 230, colorClass: 'line-gold', labelEvery: 10, valFmt: function (v) { return v.toFixed(0) + '万'; }, lastLabel: '', aria: '一等奖单注奖金走势折线图' }));
      html.push('<p class="chart-foot">区间 ' + Math.min.apply(null, vals).toFixed(0) + '—' + Math.max.apply(null, vals).toFixed(0) + ' 万元。奖金由奖池、销量与中奖注数共同决定，单期波动极大。</p>');
    }
    setCard('chartJackpot', html.join(''));
  }

  // ================================================================
  // 十四、概率分析
  // ================================================================
  function renderProbability(stats) {
    var model = probabilityModel(getDraws());
    renderProbTable(model);
    renderProbSide(model, stats);
    renderProbNotes(stats, model);
    renderBacktest();
  }

  function renderProbTable(model) {
    var html = [cardHead('奖级概率表', '组合总数 C(33,6) × 16 = ' + fmtInt(model.totalCombos))];
    html.push('<div class="table-scroll"><table class="prob-table"><thead><tr>');
    html.push('<th scope="col">奖级</th><th scope="col">中奖条件</th><th scope="col" class="num">组合数</th><th scope="col" class="num">概率</th><th scope="col" class="num">单注奖金</th><th scope="col" class="num">期望贡献</th>');
    html.push('</tr></thead><tbody>');
    for (var i = 0; i < model.tiers.length; i++) {
      var t = model.tiers[i];
      var prizeCell = t.floating ? '浮动 · 票加权 ' + fmtWan(t.prize) : fmtWan(t.prize);
      html.push('<tr>');
      html.push('<td><b>' + esc(t.name) + '</b></td>');
      html.push('<td class="muted">' + esc(t.cond) + '</td>');
      html.push('<td class="num mono">' + fmtInt(t.combos) + '</td>');
      html.push('<td class="num mono">1 / ' + fmtInt(t.oneIn) + '<span class="cell-sub">' + fmtPct(t.pct) + '</span></td>');
      html.push('<td class="num">' + prizeCell + '</td>');
      html.push('<td class="num mono">¥' + t.ev.toFixed(3) + '</td>');
      html.push('</tr>');
    }
    html.push('<tr class="prob-total"><td><b>合计</b></td><td class="muted">至少中一个奖级</td><td class="num mono">' + fmtInt(model.anyCombos) + '</td>');
    html.push('<td class="num mono">1 / ' + fmtInt(Math.round(model.totalCombos / model.anyCombos)) + '<span class="cell-sub">' + fmtPct(model.anyPct, 2) + '</span></td>');
    html.push('<td class="num">—</td><td class="num mono">¥' + model.evPer2.toFixed(3) + '</td></tr>');
    html.push('</tbody></table></div>');
    html.push('<p class="chart-foot">概率 = 该奖级组合数 ÷ 17,721,088；期望贡献 = 概率 × 单注奖金，合计即每 2 元投注的长期平均回报（约 ¥' + model.evPer2.toFixed(2) + '）。浮动奖按「单注奖金 × 中奖注数」全量票加权（一等奖剔除缺失奖金期），固定奖为规则值。</p>');
    setCard('probTable', html.join(''));
  }

  function renderProbSide(model, stats) {
    var html = [cardHead('每 2 元期望值', '浮动奖按中奖票加权：单注奖金 × 中奖注数 ÷ 中奖注数')];
    html.push('<div class="kpi-list">');
    html.push('<div class="kpi"><span>每 2 元期望回报</span><b>¥' + model.evPer2.toFixed(2) + '</b><em>期望返奖率 ' + fmtPct(model.returnRate, 1) + ' · 接近双色球约 51% 返奖规则</em></div>');
    html.push('<div class="kpi"><span>任意奖级中奖概率</span><b>' + fmtPct(model.anyPct, 2) + '</b><em>约 1 / ' + Math.round(100 / model.anyPct) + ' 注；其中六等奖占 ' + fmtPct(model.tiers[5].pct / model.anyPct * 100, 1) + '</em></div>');
    html.push('<div class="kpi"><span>实测返奖率</span><b>' + (model.actual.rate ? fmtPct(model.actual.rate * 100, 2) : '—') + '</b><em>全量 ' + model.actual.sample + ' 期：奖金总额 ÷ 销售额；近 200 期 ' + (model.actual.recent.rate ? fmtPct(model.actual.recent.rate * 100, 2) : '—') + '</em></div>');
    html.push('<div class="kpi"><span>头奖票加权均值</span><b>' + fmtWan(model.avgJackpot) + '</b><em>全量 ' + model.lvl1Periods + ' 期已知奖金按中奖注数加权；二等奖 ' + fmtWan(model.avgSecond) + '（票加权）</em></div>');
    html.push('<div class="kpi"><span>长期结论</span><b>每投 2 元<span class="kpi-sub">平均亏 ¥' + (2 - model.evPer2).toFixed(2) + '</span></b><em>期望返奖率 ' + fmtPct(model.returnRate, 1) + '，长期必亏，且波动极大</em></div>');
    html.push('</div>');
    html.push('<p class="side-note">固定奖（三~六等）合计约 ¥' + model.fixedEv.toFixed(3) + '（' + fmtPct(model.fixedRate, 1) + '），其中六等奖 ¥' + model.tiers[5].ev.toFixed(3) + '；一、二等奖为浮动奖，按「单注奖金 × 中奖注数」的票加权均值估算。</p>');
    html.push('<p class="side-note">口径说明：一等奖 ' + fmtInt(model.avgJackpot) + ' 元（' + model.lvl1Periods + ' 期已知奖金加权；2013—2015 有 ' + model.missingJackpotPeriods + ' 期、' + fmtInt(model.missingJackpotWins) + ' 注一等奖单注奖金缺失，已剔除）；二等奖票加权 ' + fmtInt(model.avgSecond) + ' 元，简单平均为 ' + fmtInt(model.avgSecondSimple) + ' 元。交叉校验：缺失奖金按 0 元计时期望 ¥' + model.evPer2Zero.toFixed(2) + '（' + fmtPct(model.returnRateZero, 1) + '）；二等奖改用简单平均则 ¥' + model.evPer2LeadCheck.toFixed(2) + '（' + fmtPct(model.returnRateLeadCheck, 1) + '）。本页主口径为票加权并剔除缺失奖金。</p>');
    html.push('<p class="side-note">敏感性：近 100 期票加权（一等奖 ' + fmtWan(model.avgJackpotRecent) + '、二等奖 ' + fmtWan(model.avgSecondRecent) + '）对应期望 ¥' + model.evPer2Recent.toFixed(2) + '（' + fmtPct(model.returnRateRecent, 1) + '），与全量接近，说明结果不依赖近期行情。</p>');
    html.push('<p class="side-note side-note--warn">期望值未计入 2026 年 12 亿元派奖的额外奖金（需单票 ≥20 元，最多使六等奖 5 元 → 10 元）；派奖资金来自调节基金，不计入长期返奖率。</p>');
    setCard('probSide', html.join(''));
  }

  function renderProbNotes(stats, model) {
    var p = 6 / RED_TOTAL;
    var expected = stats.count * p;
    var sd = Math.sqrt(stats.count * p * (1 - p));
    var counts = [];
    for (var i = 0; i < stats.redFreq.length; i++) counts.push(stats.redFreq[i].all);
    var minC = Math.min.apply(null, counts);
    var maxC = Math.max.apply(null, counts);
    var lo = Math.max(0, Math.round(expected - 3 * sd));
    var hi = Math.round(expected + 3 * sd);
    var html = [cardHead('独立随机与"热号无效"', '为什么历史统计无法提高中奖率')];
    html.push('<div class="note-grid">');
    html.push('<div class="note"><h4>每期开奖相互独立</h4><p>摇奖机没有记忆。第 ' + esc(stats.lastIssue) + ' 期开出什么号码，与下一期没有任何因果关系；任何一组 6 红 + 1 蓝组合的概率都是 1 / ' + fmtInt(model.totalCombos) + '。</p></div>');
    html.push('<div class="note"><h4>频率差异属于随机波动</h4><p>' + stats.count + ' 期里每个红球的理论出现次数是 ' + expected.toFixed(1) + ' 次（标准差约 ' + sd.toFixed(1) + '）。实际最高 ' + pad2(stats.redFreq[counts.indexOf(maxC)].n) + ' 号 ' + maxC + ' 次、最低 ' + pad2(stats.redFreq[counts.indexOf(minC)].n) + ' 号 ' + minC + ' 次，均落在 μ±3σ = ' + lo + '—' + hi + ' 的随机区间内。</p></div>');
    html.push('<div class="note"><h4>"遗漏"不等于"该出"</h4><p>遗漏值只记录过去。下一次每个红球被开出的概率恒为 6/33 ≈ 18.18%，蓝球恒为 1/16 = 6.25%，与它已经遗漏多少期无关。</p></div>');
    html.push('<div class="note"><h4>期望值为负，理性购彩</h4><p>返奖率约 50%，意味着每投入 2 元长期平均只能收回约 ¥' + model.evPer2.toFixed(2) + '。请把它当作娱乐支出，量力而行；未满 18 周岁不得购买彩票。</p></div>');
    html.push('</div>');
    setCard('probNotes', html.join(''));
  }

  function pctValue(v) {
    if (!isNum(v)) return null;
    return v <= 1 ? v * 100 : v;
  }

  function backtestRow(label, obj) {
    if (!obj) return '';
    var hits = isNum(obj.avgRedHits) ? obj.avgRedHits.toFixed(2) : '—';
    var blueRaw = isNum(obj.blueHitRate) ? obj.blueHitRate : (isNum(obj.blueRate) ? obj.blueRate : null);
    var blue = blueRaw === null ? '—' : fmtPct(pctValue(blueRaw), 2);
    var roi = isNum(obj.roiPct) ? obj.roiPct : (isNum(obj.roi) ? obj.roi * 100 : null);
    var cells = '<td>' + esc(label) + '</td><td class="num mono">' + hits + '</td><td class="num mono">' + blue + '</td><td class="num mono">' + (roi === null ? '—' : fmtPct(roi, 1)) + '</td>';
    return '<tr>' + cells + '</tr>';
  }

  function renderBacktest() {
    var engine = getEngine();
    var list = getDraws();
    var html = [cardHead('滚动回测对比', '用历史数据逐期生成推荐，与随机选号基准对比（样本外滚动）')];
    if (!engine || typeof engine.backtest !== 'function') {
      html.push('<div class="notice notice--warn"><div class="notice-body"><strong>回测数据加载中</strong><p>滚动回测由计算引擎（assets/engine.js）提供。当前引擎尚未就绪，推荐区使用本地保底评分；引擎加载后此表自动出现。</p></div><button class="btn btn-ghost btn-sm" type="button" data-action="retry-engine">重试加载引擎</button></div>');
      setCard('probBacktest', html.join(''));
      return;
    }
    var bt = null, err = '';
    try {
      bt = engine.backtest(list, { windows: [100] });
    } catch (e) {
      try { bt = engine.backtest(list); } catch (e2) { err = (e2 && e2.message) || String(e2); }
    }
    if (!bt || !bt.single || !isNum(bt.single.avgRedHits)) {
      html.push('<p class="muted">引擎回测未返回有效结果' + (err ? '：' + esc(err) : '') + '。推荐仍以引擎 recommend() 为准。</p>');
      setCard('probBacktest', html.join(''));
      return;
    }
    var n = isNum(bt.n) ? bt.n : 0;
    var windows = Array.isArray(bt.windows) ? bt.windows.join(' / ') : '100';
    html.push('<div class="table-scroll"><table class="prob-table backtest-table"><thead><tr>');
    html.push('<th scope="col">策略</th><th scope="col" class="num">平均红球命中</th><th scope="col" class="num">蓝球命中率</th><th scope="col" class="num">返奖率</th>');
    html.push('</tr></thead><tbody>');
    html.push(backtestRow('模型单式（2 元）', bt.single));
    html.push(backtestRow('随机基准（2 元）', bt.random));
    html.push(backtestRow('模型 7+2（28 元）', bt.sevenTwo));
    if (bt.randomSevenTwo) html.push(backtestRow('随机 7+2（28 元）', bt.randomSevenTwo));
    html.push('</tbody></table></div>');
    html.push('<p class="chart-foot">回测期数 ' + n + '，滚动窗口 ' + esc(windows) + ' 期；<b>返奖率 = 累计回报 ÷ 累计投入</b>（低于 100% 即为亏损，例如 14.2% 表示每投入 100 元平均收回 14.2 元），按各期实际公布的奖金计算。短期返奖率受浮动奖（一、二等奖）主导波动极大，模型命中率与随机基准的差异通常不显著。</p>');
    setCard('probBacktest', html.join(''));
  }

  // ================================================================
  // 十五、吉林专区
  // ================================================================
  var RULE_LABELS = {
    drawTime: '开奖时间',
    claim: '兑奖期限',
    topPrize: '一等奖兑奖地点',
    claimPlace: '兑奖地点',
    claimMaterials: '兑奖材料',
    tax: '偶然所得税',
    minor: '未成年人保护',
    hotline: '客服热线',
    official: '官方渠道',
    channel: '购彩渠道'
  };

  function safeUrl(u) {
    u = String(u || '');
    if (u.indexOf('https://') === 0 || u.indexOf('http://') === 0) return u;
    return '';
  }

  function linkHTML(text, url) {
    var u = safeUrl(url);
    if (!u) return esc(text);
    return '<a href="' + esc(u) + '" target="_blank" rel="noopener noreferrer">' + esc(text) + '</a>';
  }

  function jlCard(title, sub, body) {
    return '<article class="card jl-card"><div class="jl-card-head"><h3>' + esc(title) + '</h3>' + (sub ? '<p>' + esc(sub) + '</p>' : '') + '</div>' + body + '</article>';
  }

  // 地区选择：优先「按 IP 自动识别」结果，手动选择记录在本机，可一键恢复自动
  var REGION_STATE = { info: null, loading: false, error: '' };
  var REGION_FALLBACK = '吉林';

  function regionMonitored() {
    var jl = window.__JL__ || {};
    var rc = jl.regionConfig || {};
    return rc.monitored || jl.monitoredRegion || jl.region || REGION_FALLBACK;
  }
  function regionList() {
    var jl = window.__JL__ || {};
    var rc = jl.regionConfig || {};
    var info = REGION_STATE.info || {};
    var arr = Array.isArray(info.regions) && info.regions.length ? info.regions : (Array.isArray(rc.regions) ? rc.regions : []);
    return arr.filter(function (r) { return r && r.name; });
  }
  function regionSelected() {
    var names = regionList().map(function (r) { return r.name; });
    var stored = '';
    try { stored = localStorage.getItem('ssq-region') || ''; } catch (e) {}
    if (stored && (!names.length || names.indexOf(stored) >= 0)) return stored;
    var info = REGION_STATE.info || {};
    if (info.region && (!names.length || names.indexOf(info.region) >= 0)) return info.region;
    return regionMonitored();
  }
  function fetchRegionInfo(force, then) {
    if (REGION_STATE.loading) return;
    if (REGION_STATE.info && !force) { if (then) then(REGION_STATE.info); return; }
    REGION_STATE.loading = true;
    var finish = function () {
      REGION_STATE.loading = false;
      if (then) then(REGION_STATE.info);
      renderJilin();
    };
    try {
      fetch('/api/region', { cache: 'no-store' })
        .then(function (r) { return r.ok ? r.json() : null; })
        .then(function (j) {
          if (j && j.ok !== false) { REGION_STATE.info = j; window.__SSQ_REGION__ = j; }
          else if (j && j.message) REGION_STATE.error = String(j.message);
        })
        .catch(function () { REGION_STATE.error = '无法连接 /api/region'; })
        .then(finish, finish);
    } catch (e) { REGION_STATE.error = String((e && e.message) || e); finish(); }
  }

  function renderJilin() {
    var grid = $('jilinGrid');
    if (!grid) return;
    var jl = window.__JL__;
    if (!jl || typeof jl !== 'object') {
      var placeholder = [];
      placeholder.push('<article class="card jl-card jl-empty">');
      placeholder.push('<div class="placeholder">');
      placeholder.push('<span class="pill pill--warn"><i class="dot"></i>数据采集中</span>');
      placeholder.push('<h3>吉林专区数据尚未就绪</h3>');
      placeholder.push('<p>data/jilin.js 由吉林研究员每日采集官方渠道（吉林省福彩中心、中彩网等），完成后面板自动展示：政策动态、公益金分配、派奖活动、本地中奖与兑奖规则。</p>');
      placeholder.push('<ul class="placeholder-list">');
      placeholder.push('<li>国家 / 省级政策与公告原文来源</li>');
      placeholder.push('<li>彩票公益金分配与吉林省使用项目</li>');
      placeholder.push('<li>双色球派奖活动（全国 / 吉林）</li>');
      placeholder.push('<li>吉林省一等奖中奖动态与兑奖指引</li>');
      placeholder.push('</ul>');
      placeholder.push('<p class="muted">通用规则（以官方公告为准）：每周二、四、日 21:15 开奖；兑奖期限为开奖之日起 60 个自然日。</p>');
      placeholder.push('</div></article>');
      grid.innerHTML = placeholder.join('');
      return;
    }

    if (!REGION_STATE.info && !REGION_STATE.loading) fetchRegionInfo(false, null);

    var cards = [];
    var mon = regionMonitored();
    var sel = regionSelected();
    var regions = regionList();
    var info = REGION_STATE.info || {};

    // 标题 / 副标题跟随监控地区（默认 吉林）
    var jlTitle = $('jilinTitle');
    var jlDesc = $('jilinDesc');
    if (jlTitle) jlTitle.textContent = mon + '双色球专区';
    var jlKicker = document.querySelector('#jilin .kicker');
    if (jlKicker) jlKicker.textContent = mon === '吉林' ? 'JILIN' : mon + ' PROVINCE';
    var jlTabName = document.querySelector('#tabBar [data-tab="jilin"] .tab-name');
    if (jlTabName) jlTabName.textContent = mon + '专区';
    if (jlDesc) {
      jlDesc.textContent = mon + '省福彩政策、公益金、派奖活动、本地中奖与兑奖规则。数据由' + mon +
        '研究员采集自官方渠道，每日更新。' + (sel !== mon ? ' 当前查看' + sel + '的官方入口与本地中奖。' : '');
    }

    // 访问地区（按 IP 自动识别 / 手动切换）
    var rgHtml = [];
    rgHtml.push('<div class="jl-region-row">');
    rgHtml.push('<label class="jl-region-label" for="jlRegionSelect">地区</label>');
    rgHtml.push('<select id="jlRegionSelect" class="jl-region-select" data-region-select="1">');
    for (var ri = 0; ri < regions.length; ri++) {
      var rn = regions[ri].name;
      rgHtml.push('<option value="' + esc(rn) + '"' + (rn === sel ? ' selected' : '') + '>' + esc(rn) + (rn === mon ? '（监控）' : '') + '</option>');
    }
    if (!regions.length) rgHtml.push('<option value="' + esc(sel) + '" selected>' + esc(sel) + '</option>');
    rgHtml.push('</select>');
    if (info.auto && info.region) {
      rgHtml.push('<span class="jl-region-badge jl-region-badge--auto">已按 IP 自动识别：' + esc(info.region) + '</span>');
    } else if (info.reason === 'private-ip') {
      rgHtml.push('<span class="jl-region-badge">局域网访问 · 默认 ' + esc(info.defaultRegion || mon) + '</span>');
    } else {
      rgHtml.push('<span class="jl-region-badge">默认地区：' + esc(info.defaultRegion || mon) + '</span>');
    }
    if (info.ip) rgHtml.push('<span class="jl-region-ip mono">IP ' + esc(info.ip) + '</span>');
    rgHtml.push('<button type="button" class="btn btn-ghost btn-sm" data-region-auto="1">按 IP 重新识别</button>');
    rgHtml.push('</div>');
    if (info.message) rgHtml.push('<p class="jl-region-msg">' + esc(info.message) + '</p>');
    else if (REGION_STATE.error) rgHtml.push('<p class="jl-region-msg muted">' + esc(REGION_STATE.error) + '</p>');
    rgHtml.push('<p class="muted jl-region-tip">切换地区会同步「官方入口」与该省份的「本地中奖」统计；政策、公益金与告警仍来自监控地区（' + esc(mon) + '）。手动选择会记在本机，点「按 IP 重新识别」即可恢复自动。</p>');
    cards.push(jlCard('访问地区', '按访客公网 IP 自动识别，也可手动切换', rgHtml.join('')));

    // 官方入口（随选中地区变化）
    var selCfg = null;
    for (var si = 0; si < regions.length; si++) { if (regions[si].name === sel) { selCfg = regions[si]; break; } }
    var offs = selCfg && Array.isArray(selCfg.official) ? selCfg.official : [];
    var ofHtml = [];
    if (offs.length) {
      ofHtml.push('<ul class="jl-offsite-list">');
      for (var oi = 0; oi < offs.length; oi++) {
        var off = offs[oi] || {};
        var host = '';
        try { host = new URL(off.url).host; } catch (e) { host = ''; }
        ofHtml.push('<li><span class="jl-offsite-name">' + linkHTML(off.name || '官方渠道', off.url) + '</span><span class="muted mono">' + esc(host) + '</span></li>');
      }
      ofHtml.push('</ul>');
    } else {
      ofHtml.push('<p class="muted">' + esc(sel) + ' 暂无内置官方入口。可先访问 ' + linkHTML('中国福彩网', 'https://www.cwl.gov.cn/') + ' 查询全国开奖与政策，或在 config/regions.json 中为该地区补充 official 链接后重跑抓取。</p>');
    }
    ofHtml.push('<p class="muted jl-region-tip">链接来自 config/regions.json，可自行增删；点开为官方站点新窗口。</p>');
    cards.push(jlCard('官方入口 · ' + sel, '该地区福彩 / 财政 / 民政官方站点', ofHtml.join('')));

    // 监控状态
    var monitoring = jl.monitoring || {};
    var mHtml = [];
    mHtml.push('<div class="jl-status-line"><span class="pill ' + (monitoring.enabled === false ? 'pill--warn' : 'pill--ok') + '"><i class="dot"></i>' + (monitoring.enabled === false ? '监控暂停' : '监控中 · ' + esc(monitoring.interval || '每日更新')) + '</span>');
    if (jl.updatedAt) mHtml.push('<span class="muted">数据更新 ' + esc(fmtDateTime(jl.updatedAt)) + '</span>');
    mHtml.push('</div>');
    var sources = Array.isArray(monitoring.sources) ? monitoring.sources : [];
    if (sources.length) {
      mHtml.push('<ul class="monitor-list">');
      for (var s = 0; s < sources.length; s++) {
        var src = sources[s] || {};
        mHtml.push('<li><span class="monitor-name">' + linkHTML(src.name || '来源', src.url) + '</span><span class="muted">' + esc(src.type || '') + (src.lastCheck ? ' · 最后检查 ' + esc(src.lastCheck) : '') + '</span></li>');
      }
      mHtml.push('</ul>');
    }
    if (monitoring.editable) {
      mHtml.push('<p class="muted jl-source-hint">' + (mon === '吉林'
        ? '来源可自行更换或增删：编辑 config/jilin-sources.json（或设置 JILIN_SOURCE_URLS 环境变量），再运行一次抓取脚本即可生效。'
        : '监控地区由 config/regions.json 的 monitored 字段决定（默认「吉林」，也可用 REGION 环境变量覆盖）；来源为该地区 official 入口 + 中国福彩网，改配置后重跑 scripts/fetch_jilin.mjs 生效。') + '</p>');
    }
    cards.push('<article class="card jl-card jl-status-card"><div class="jl-card-head"><h3>' + esc(mon) + '福彩监控</h3><p>官方渠道内容监控，更新自动同步到本页</p></div>' + mHtml.join('') + '</article>');

    // 政策动态
    var policies = Array.isArray(jl.policies) ? jl.policies.slice(0, 8) : [];
    var pHtml = [];
    if (!policies.length) {
      pHtml.push('<p class="muted">暂无政策数据。</p>');
    } else {
      pHtml.push('<ul class="policy-list">');
      for (var i = 0; i < policies.length; i++) {
        var p = policies[i] || {};
        pHtml.push('<li class="policy-item">');
        pHtml.push('<div class="policy-meta"><span class="tag">' + esc(p.level || '政策') + '</span><time>' + esc(p.date || '') + '</time></div>');
        pHtml.push('<h4>' + linkHTML(p.title || '未命名政策', p.url) + '</h4>');
        if (p.summary) pHtml.push('<p>' + esc(p.summary) + '</p>');
        var srcName = p.source ? '来源：' + p.source : '';
        if (srcName) pHtml.push('<p class="src">' + esc(srcName) + '</p>');
        pHtml.push('</li>');
      }
      pHtml.push('</ul>');
    }
    cards.push(jlCard('政策与公告', '国家 / ' + mon + ' 省级政策、派奖与监管动态' + (sel !== mon ? '（当前地区 ' + sel + ' 暂无独立政策源）' : ''), pHtml.join('')));

    // 公益金
    var welfare = jl.welfare || {};
    var wHtml = [];
    if (welfare.fundSummary) wHtml.push('<p class="jl-summary">' + esc(welfare.fundSummary) + '</p>');
    var allocs = Array.isArray(welfare.allocations) ? welfare.allocations.slice(0, 5) : [];
    if (allocs.length) {
      wHtml.push('<div class="table-scroll"><table class="mini-table"><thead><tr><th>年度</th><th class="num">公益金总额</th><th>分配明细</th></tr></thead><tbody>');
      for (var a = 0; a < allocs.length; a++) {
        var al = allocs[a] || {};
        var detail = [];
        var ds = Array.isArray(al.detail) ? al.detail : [];
        for (var d = 0; d < ds.length; d++) {
          if (!ds[d]) continue;
          detail.push((ds[d].item || '') + (isNum(ds[d].amount) ? ' ' + fmtWan(ds[d].amount) : ''));
        }
        wHtml.push('<tr><td class="mono">' + esc(al.year || '') + '</td><td class="num mono">' + (isNum(al.total) ? fmtMoney(al.total) : '—') + '</td><td class="muted">' + esc(detail.join('；') || '—') + '</td></tr>');
      }
      wHtml.push('</tbody></table></div>');
    }
    var projects = Array.isArray(welfare.projects) ? welfare.projects.slice(0, 5) : [];
    if (projects.length) {
      wHtml.push('<ul class="project-list">');
      for (var pr = 0; pr < projects.length; pr++) {
        var pj = projects[pr] || {};
        wHtml.push('<li><b>' + esc(pj.name || '公益项目') + '</b><span class="muted">' + esc(pj.year || '') + (isNum(pj.money) ? ' · ' + fmtMoney(pj.money) : '') + '</span>' + (pj.desc ? '<p>' + esc(pj.desc) + '</p>' : '') + '</li>');
      }
      wHtml.push('</ul>');
    }
    if (!wHtml.length) wHtml.push('<p class="muted">暂无公益金数据。</p>');
    cards.push(jlCard('彩票公益金', mon + '分配与公益项目' + (sel !== mon ? '（监控地区：' + mon + '）' : ''), wHtml.join('')));

    // 本地中奖（随选中地区切换，数据来自开奖公告的省份统计）
    var wins = jl.localWins || {};
    var bp = wins.byProvince && typeof wins.byProvince === 'object' ? wins.byProvince : {};
    var wsel = bp[sel] || null;
    var useMon = !wsel && sel === mon;
    var cnt30 = wsel ? wsel.count30d : (useMon ? wins.count30d : 0);
    var totalCnt = wsel ? wsel.totalCount : (useMon ? wins.totalCount : 0);
    var sharePct = wsel ? wsel.sharePct : (useMon ? wins.jilinSharePct : null);
    var lHtml = [];
    lHtml.push('<div class="jl-kpis">');
    lHtml.push('<div class="jl-kpi"><span>近 30 天</span><b>' + (isNum(cnt30) ? cnt30 + ' 注' : '—') + '</b></div>');
    lHtml.push('<div class="jl-kpi"><span>累计</span><b>' + (isNum(totalCnt) ? fmtInt(totalCnt) + ' 注' : '—') + '</b></div>');
    lHtml.push('<div class="jl-kpi"><span>占全国</span><b>' + (isNum(sharePct) ? sharePct.toFixed(2) + '%' : '—') + '</b></div>');
    lHtml.push('</div>');
    var recents = wsel && Array.isArray(wsel.recent) ? wsel.recent : (useMon && Array.isArray(wins.recent) ? wins.recent : []);
    recents = recents.slice(0, 8);
    if (recents.length) {
      lHtml.push('<ul class="win-list">');
      for (var w = 0; w < recents.length; w++) {
        var wi = recents[w] || {};
        lHtml.push('<li><span class="mono">' + esc(wi.issue || '') + '</span><span class="muted">' + esc(wi.date || '') + '</span><b>' + (isNum(wi.n) ? wi.n + ' 注' : '—') + '</b><span class="win-money">' + (isNum(wi.amount) ? fmtWan(wi.amount) : '') + '</span></li>');
      }
      lHtml.push('</ul>');
    } else {
      lHtml.push('<p class="muted">暂无本地中奖记录。</p>');
    }
    cards.push(jlCard(sel + '本地中奖', sel + '双色球一等奖动态（按开奖公告省份统计）', lHtml.join('')));

    // 兑奖规则
    var rules = jl.rules || {};
    var rHtml = ['<dl class="rule-list">'];
    var ruleKeys = 0;
    for (var key in rules) {
      if (!Object.prototype.hasOwnProperty.call(rules, key)) continue;
      var rv = rules[key];
      if (rv === null || rv === undefined || rv === '' || typeof rv === 'object') continue;
      rHtml.push('<div class="rule-row"><dt>' + esc(RULE_LABELS[key] || key) + '</dt><dd>' + esc(rv) + '</dd></div>');
      ruleKeys++;
    }
    rHtml.push('</dl>');
    if (!ruleKeys) rHtml.push('<p class="muted">暂无规则数据。</p>');
    cards.push(jlCard('兑奖与购彩规则', mon + '福彩兑奖指引' + (sel !== mon ? '（监控地区：' + mon + '）' : ''), rHtml.join('')));

    // 提醒
    var alerts = Array.isArray(jl.alerts) ? jl.alerts.slice(0, 6) : [];
    if (alerts.length) {
      var aHtml = ['<ul class="alert-list">'];
      for (var ai = 0; ai < alerts.length; ai++) {
        var at = alerts[ai] || {};
        var lvl = String(at.level || 'info');
        aHtml.push('<li class="alert-item alert-item--' + esc(lvl) + '"><div class="alert-head"><span class="tag">' + esc(lvl) + '</span><time>' + esc(at.date || '') + '</time></div><h4>' + esc(at.title || '') + '</h4><p>' + esc(at.content || '') + '</p></li>');
      }
      aHtml.push('</ul>');
      cards.push(jlCard('公告提醒', '派奖、兑奖与政策变更提醒', aHtml.join('')));
    }

    grid.innerHTML = cards.join('');

    if (!grid.__regionBound) {
      grid.__regionBound = true;
      grid.addEventListener('change', function (e) {
        var t = e.target;
        if (!t || !t.getAttribute || !t.getAttribute('data-region-select')) return;
        try { localStorage.setItem('ssq-region', t.value); } catch (err) {}
        renderJilin();
      });
      grid.addEventListener('click', function (e) {
        var t = e.target && e.target.closest ? e.target.closest('[data-region-auto]') : null;
        if (!t) return;
        try { localStorage.removeItem('ssq-region'); } catch (err) {}
        fetchRegionInfo(true, null);
      });
    }
  }

  // ================================================================
  // 十六、每期分析归档
  // ================================================================
  function normalizePeriods(raw) {
    if (!raw) return [];
    var arr = null;
    if (Array.isArray(raw)) {
      arr = raw;
    } else if (raw && Array.isArray(raw.periods)) {
      arr = raw.periods;
    } else if (raw && Array.isArray(raw.items)) {
      arr = raw.items;
    } else if (raw && Array.isArray(raw.archive)) {
      arr = raw.archive;
    } else if (raw && typeof raw === 'object') {
      arr = [];
      for (var k in raw) {
        if (!Object.prototype.hasOwnProperty.call(raw, k)) continue;
        var v = raw[k];
        if (v && typeof v === 'object' && !Array.isArray(v)) {
          if (!v.issue) v.issue = k;
          arr.push(v);
        }
      }
    }
    if (!arr) return [];
    arr = arr.filter(function (x) { return x && typeof x === 'object'; });
    arr.sort(function (a, b) { return String(b.issue || '').localeCompare(String(a.issue || '')); });
    return arr;
  }

  function periodSingle(p) {
    if (p.single && Array.isArray(p.single.red) && p.single.red.length === 6) {
      return { red: p.single.red, blue: Number(p.single.blue), rationale: p.single.rationale };
    }
    if (p.recommend && p.recommend.single) {
      var s = p.recommend.single;
      if (Array.isArray(s.red) && s.red.length === 6) return { red: s.red, blue: Number(s.blue), rationale: s.rationale };
    }
    if (Array.isArray(p.red) && p.red.length === 6) return { red: p.red, blue: Number(p.blue), rationale: p.rationale };
    return null;
  }

  function periodSeven(p) {
    if (p.sevenTwo && Array.isArray(p.sevenTwo.red)) return p.sevenTwo;
    if (p.recommend && p.recommend.sevenTwo) return p.recommend.sevenTwo;
    if (Array.isArray(p.red7)) return { red: p.red7, blue: p.blue2 || [], combos: p.combos };
    return null;
  }

  function periodSummaryHTML(p) {
    var text = p.summary || p.analysis || p.note || '';
    if (!text && Array.isArray(p.rationale)) text = p.rationale.join(' ');
    if (!text && p.recommend && Array.isArray(p.recommend.single && p.recommend.single.rationale)) text = p.recommend.single.rationale.join(' ');
    if (!text) return '';
    return '<p class="archive-summary">' + esc(text) + '</p>';
  }

  function renderArchive(list) {
    var container = $('archiveList');
    if (!container) return;
    var periods = normalizePeriods(window.__PERIODS__);
    if (periods.length) {
      var html = [];
      var shown = periods.slice(0, 12);
      for (var i = 0; i < shown.length; i++) {
        var p = shown[i];
        var single = periodSingle(p);
        var seven = periodSeven(p);
        html.push('<details class="card archive-item"' + (i === 0 ? ' open' : '') + '>');
        html.push('<summary class="archive-sum">');
        html.push('<span class="archive-issue mono">第 ' + esc(p.issue || '—') + ' 期</span>');
        html.push('<span class="archive-date">' + esc(p.date || '') + (p.targetIssue ? ' · 推荐 ' + esc(p.targetIssue) : '') + '</span>');
        if (single) html.push('<span class="archive-balls">' + miniBalls(single.red, single.blue) + '</span>');
        html.push('<span class="archive-chip">分析归档</span>');
        html.push('</summary>');
        html.push('<div class="archive-body">');
        html.push(periodSummaryHTML(p));
        var rationale = (single && Array.isArray(single.rationale)) ? single.rationale : (Array.isArray(p.rationale) ? p.rationale : []);
        if (rationale.length) html.push(rationaleList(rationale));
        if (seven) {
          html.push('<div class="archive-recs">');
          if (single) html.push('<div class="archive-rec"><span class="rec-label">单式（2 元）</span>' + miniBalls(single.red, single.blue) + '</div>');
          html.push('<div class="archive-rec"><span class="rec-label">7+2（28 元）</span>' + miniBalls(seven.red || [], (seven.blue && seven.blue.length) ? seven.blue[0] : null) + '</div>');
          html.push('</div>');
          var combos = normalizeCombos({ sevenTwo: seven });
          if (combos.length) {
            html.push('<details class="combos"><summary>展开 ' + combos.length + ' 注明细</summary><ol class="combo-list">');
            for (var c = 0; c < combos.length; c++) html.push('<li><span class="combo-issue">' + pad2(c + 1) + '</span><span class="combo-nums">' + formatSingle(combos[c].red, combos[c].blue) + '</span></li>');
            html.push('</ol></details>');
          }
        }
        html.push('</div></details>');
      }
      container.innerHTML = html.join('');
      return;
    }

    // 归档尚未生成：展示本地开奖回顾 + 说明
    var html2 = [];
    html2.push('<article class="card archive-placeholder">');
    html2.push('<div class="placeholder"><span class="pill pill--warn"><i class="dot"></i>归档生成中</span>');
    html2.push('<h3>每期分析归档尚未就绪</h3>');
    html2.push('<p>data/periods/index.js 由分析引擎生成，包含每期分析摘要、推荐号码与命中结果。生成后本区自动展示最近 12 期，可逐期展开。</p>');
    html2.push('</div></article>');
    var recent = list.slice(-5).reverse();
    for (var j = 0; j < recent.length; j++) {
      var d = recent[j];
      var sum = 0, mn = 99, mx = -1, odd = 0;
      for (var k = 0; k < d.red.length; k++) {
        sum += d.red[k];
        if (d.red[k] < mn) mn = d.red[k];
        if (d.red[k] > mx) mx = d.red[k];
        if (d.red[k] % 2 === 1) odd++;
      }
      html2.push('<article class="card archive-item archive-item--static">');
      html2.push('<div class="archive-sum"><span class="archive-issue mono">第 ' + esc(d.issue) + ' 期</span><span class="archive-date">' + esc(d.date) + ' ' + esc(d.week ? '周' + d.week : dayCn(d.date)) + '</span><span class="archive-balls">' + miniBalls(d.red, d.blue) + '</span><span class="archive-chip archive-chip--muted">开奖回顾</span></div>');
      html2.push('<div class="archive-body"><p class="archive-summary">开奖号码 ' + formatSingle(d.red, d.blue) + '；和值 ' + sum + '，跨度 ' + (mx - mn) + '，奇偶 ' + odd + ':' + (6 - odd) + '，一等奖 ' + (prizeWins(d, 1) || '—') + ' 注。本地回顾由开奖数据自动生成，非模型分析。</p></div>');
      html2.push('</article>');
    }
    container.innerHTML = html2.join('');
  }

  // ================================================================
  // 十六补、跨模型对照测试（window.__EXT__，Lead 维护的第三方推荐登记簿）
  // 规则: 号码原样登记、不删改；按官方开奖与真实单注奖金结算。
  // ================================================================
  function getExternalItems() {
    var ext = window.__EXT__;
    if (!ext || !Array.isArray(ext.items)) return [];
    return ext.items;
  }

  /** 是否处于 2026 年 12 亿元派奖期（第 2026128—2026145 期，预排 18 期） */
  function isPromoIssue(issue) {
    if (!PROMO.active) return false;
    var s = String(issue || '');
    return s >= PROMO.startIssue && s <= PROMO.endIssue;
  }

  /** 单式结算：投入 2 元 */
  function settleSingle(red, blue, draw) {
    var hits = countIntersect(red, draw.red);
    var blueHit = Number(blue) === Number(draw.blue);
    var level = prizeLevel(hits, blueHit);
    var payout = payoutFor(draw, level);
    return { hits: hits, blueHit: blueHit, level: level, payout: payout, invest: 2, pnl: payout - 2 };
  }

  /** 7+2 复式结算：逐注（14 注）结算，再按派奖规则加奖（六等奖每注 +5 元） */
  function settleSevenTwo(sevenTwo, draw, issue) {
    var red = Array.isArray(sevenTwo.red) ? sevenTwo.red : [];
    var blue = Array.isArray(sevenTwo.blue) ? sevenTwo.blue : [];
    var combos = normalizeCombos({ sevenTwo: sevenTwo });
    var comboRows = [];
    var base = 0, sixth = 0, levelCounts = {};
    for (var i = 0; i < combos.length; i++) {
      var c = combos[i];
      var hits = countIntersect(c.red, draw.red);
      var blueHit = Number(c.blue) === Number(draw.blue);
      var level = prizeLevel(hits, blueHit);
      var payout = payoutFor(draw, level);
      base += payout;
      if (level === 6) sixth++;
      levelCounts[level] = (levelCounts[level] || 0) + 1;
      comboRows.push({ red: c.red, blue: c.blue, hits: hits, blueHit: blueHit, level: level, payout: payout });
    }
    var blueMatched = 0;
    for (var b = 0; b < blue.length; b++) {
      if (Number(blue[b]) === Number(draw.blue)) blueMatched++;
    }
    var cost = isNum(sevenTwo.cost) ? sevenTwo.cost : combos.length * 2;
    var eligible = cost >= PROMO.threshold && isPromoIssue(issue);
    var promoExtra = eligible ? sixth * 5 : 0;
    var total = base + promoExtra;
    return {
      red: red,
      blue: blue,
      redHits: countIntersect(red, draw.red),
      blueMatched: blueMatched,
      combos: comboRows,
      sixth: sixth,
      levelCounts: levelCounts,
      base: base,
      invest: cost,
      promoEligible: eligible,
      promoExtra: promoExtra,
      total: total,
      pnl: total - cost
    };
  }

  function fmtSignedMoney(v) {
    if (!isNum(v)) return '—';
    if (v === 0) return '0 元';
    var abs = Math.abs(v);
    var body;
    if (abs >= 1e4) body = (abs / 1e4).toFixed(2) + ' 万元';
    else if (Math.abs(abs - Math.round(abs)) > 0.005) body = abs.toFixed(2) + ' 元';
    else body = fmtInt(abs) + ' 元';
    return (v > 0 ? '+' : '-') + body;
  }
  function pnlClass(v) {
    if (v > 0) return 'ext-pnl--pos';
    if (v < 0) return 'ext-pnl--neg';
    return 'ext-pnl--zero';
  }

  /** 计算某期「本站引擎回放」推荐（只用该期之前的数据，避免未来函数） */
  function engineReplayForIssue(list, index, issue) {
    var pub = getPublishedRec(issue); // 对照表也以"实际发布过的号码"为准
    if (pub) return { rec: pub, source: 'engine' };
    var engine = getEngine();
    if (engine && typeof engine.recommend === 'function') {
      try {
        var r = engine.recommend(list.slice(0, index), issue);
        if (validRecommend(r)) return { rec: r, source: 'engine' };
      } catch (e) { /* 降级到本地评分 */ }
    }
    return { rec: localRecommend(computeLocalStats(list.slice(0, index)), issue), source: 'local' };
  }

  function extStatusTag(settle) {
    if (!settle) return '';
    if (!settle.level) return '<span class="level-tag level-tag--none">未中奖</span>';
    return '<span class="level-tag level-tag--' + settle.level + '">' + esc(levelName(settle.level)) + '</span>';
  }

  function renderExternalItem(item, draw, list) {
    var html = [];
    var drawn = !!draw;
    var single = item.single && validRed(item.single.red, 6) ? item.single : null;
    var seven = item.sevenTwo && Array.isArray(item.sevenTwo.red) && item.sevenTwo.red.length === 7 ? item.sevenTwo : null;
    var singleRes = single && drawn ? settleSingle(single.red, single.blue, draw) : null;
    var sevenRes = seven && drawn ? settleSevenTwo(seven, draw, item.issue) : null;

    html.push('<article class="ext-item">');
    html.push('<div class="ext-item-head">');
    html.push('<div><p class="rec-label">REGISTERED · 第三方登记</p>');
    html.push('<h3>' + esc(item.label || '其他模型推荐') + '</h3>');
    html.push('<p class="ext-source">来源：' + esc(item.source || '未注明') + (item.submittedAt ? ' · 提交 ' + esc(fmtDateTime(item.submittedAt)) : '') + (item.note ? ' · ' + esc(item.note) : '') + '</p></div>');
    html.push('<span class="pill ' + (drawn ? 'pill--ok' : 'pill--warn') + '"><i class="dot"></i>第 ' + esc(item.issue) + ' 期 · ' + (drawn ? '已开奖' : '待开奖') + '</span>');
    html.push('</div>');

    if (drawn) {
      html.push('<p class="ext-draw-line">实际开奖：' + miniBalls(draw.red, draw.blue) + ' <span class="muted">' + esc(draw.date) + ' ' + esc(draw.week ? '周' + draw.week : dayCn(draw.date)) + '</span></p>');
    } else {
      html.push('<p class="ext-pending">该期尚未开奖：数据更新后自动按官方结果结算（推荐号码原样登记）。</p>');
    }

    // —— 单式 ——
    if (single) {
      html.push('<div class="ext-block">');
      html.push('<div class="ext-block-head"><span class="ext-kind">单式 · 2 元</span>' + (drawn ? extStatusTag(singleRes) : '') + '</div>');
      html.push(miniBalls(single.red, single.blue));
      if (drawn) {
        html.push('<div class="ext-metrics">');
        html.push('<span>红球命中 <b>' + singleRes.hits + '</b>/6</span>');
        html.push('<span>蓝球 <b>' + (singleRes.blueHit ? '命中' : '未中') + '</b></span>');
        html.push('<span>投入 <b>2 元</b></span>');
        html.push('<span>回报 <b>' + formatYuanZero(singleRes.payout) + '</b></span>');
        html.push('<span class="ext-pnl ' + pnlClass(singleRes.pnl) + '">盈亏 ' + fmtSignedMoney(singleRes.pnl) + '</span>');
        html.push('</div>');
      }
      html.push('</div>');
    }

    // —— 7+2 复式 ——
    if (seven) {
      html.push('<div class="ext-block">');
      html.push('<div class="ext-block-head"><span class="ext-kind">7+2 复式 · 28 元 · 14 注</span>');
      if (drawn && sevenRes) {
        html.push(sevenRes.promoEligible
          ? '<span class="ext-tag ext-tag--promo">派奖资格：参与（28 元 ≥ 20 元）</span>'
          : '<span class="ext-tag ext-tag--muted">派奖资格：不参与（不在派奖期或未达 20 元）</span>');
      }
      html.push('</div>');
      html.push(miniBallsMulti(seven.red, seven.blue));
      if (drawn && sevenRes) {
        html.push('<div class="ext-metrics">');
        html.push('<span>红球命中 <b>' + sevenRes.redHits + '</b>/7</span>');
        html.push('<span>蓝球命中 <b>' + sevenRes.blueMatched + '</b>/2</span>');
        html.push('<span>六等奖 <b>' + sevenRes.sixth + '</b> 注</span>');
        html.push('<span>基础回报 <b>' + formatYuanZero(sevenRes.base) + '</b></span>');
        html.push('<span>派奖加奖 <b>' + (sevenRes.promoExtra ? '+' + fmtInt(sevenRes.promoExtra) + ' 元' : '—') + '</b></span>');
        html.push('<span>总回报 <b>' + formatYuanZero(sevenRes.total) + '</b></span>');
        html.push('<span class="ext-pnl ' + pnlClass(sevenRes.pnl) + '">盈亏 ' + fmtSignedMoney(sevenRes.pnl) + '</span>');
        html.push('</div>');
        html.push('<p class="ext-formula">结算：14 注基础回报 ' + formatYuanZero(sevenRes.base) + (sevenRes.promoExtra ? ' + 派奖加奖 ' + fmtInt(sevenRes.promoExtra) + ' 元（' + sevenRes.sixth + ' 注六等奖 × 5 元）' : '') + ' = 总回报 ' + formatYuanZero(sevenRes.total) + '，投入 ' + sevenRes.invest + ' 元，盈亏 ' + fmtSignedMoney(sevenRes.pnl) + '。</p>');
        if (sevenRes.combos.length) {
          html.push('<details class="combos"><summary>展开 14 注逐注结算</summary><ol class="combo-list combo-list--ext">');
          for (var ci = 0; ci < sevenRes.combos.length; ci++) {
            var cr = sevenRes.combos[ci];
            html.push('<li><span class="combo-issue">' + pad2(ci + 1) + '</span><span class="combo-nums">' + formatSingle(cr.red, cr.blue) + '</span><span class="combo-result">' + (cr.level ? levelName(cr.level) + ' ¥' + fmtInt(cr.payout) : '未中奖') + '</span></li>');
          }
          html.push('</ol></details>');
        }
      }
      html.push('</div>');
    }
    html.push('</article>');
    return html.join('');
  }

  function extSummaryRowHTML(row) {
    var h = ['<tr class="' + row.cls + '">'];
    h.push('<td><b>' + esc(row.label) + '</b>' + (row.sub ? '<span class="cell-sub">' + esc(row.sub) + '</span>' : '') + '</td>');
    h.push('<td>' + row.numbers + '</td>');
    h.push('<td class="num mono">' + row.red + '</td>');
    h.push('<td class="num mono">' + row.blue + '</td>');
    h.push('<td class="num mono">' + row.invest + '</td>');
    h.push('<td class="num mono">' + row.base + '</td>');
    h.push('<td class="num mono">' + row.promo + '</td>');
    h.push('<td class="num mono">' + row.total + '</td>');
    h.push('<td class="num"><span class="ext-pnl ' + pnlClass(row.pnl) + '">' + fmtNum(row.pnl, true) + '</span></td>');
    h.push('</tr>');
    return h.join('');
  }

  function extTableBlockHTML(title, sub, rows) {
    var h = ['<div class="ext-table-block">'];
    h.push('<h4>' + esc(title) + '</h4>');
    if (sub) h.push('<p class="ext-table-sub">' + esc(sub) + '</p>');
    h.push('<div class="table-scroll"><table class="ext-table ext-table--duo"><thead><tr>');
    h.push('<th scope="col">来源</th><th scope="col">号码</th><th scope="col" class="num">红球命中</th><th scope="col" class="num">蓝球命中</th><th scope="col" class="num">投入<br>(元)</th><th scope="col" class="num">基础回报<br>(元)</th><th scope="col" class="num">派奖加奖<br>(元)</th><th scope="col" class="num">总回报<br>(元)</th><th scope="col" class="num">盈亏<br>(元)</th>');
    h.push('</tr></thead><tbody>');
    for (var i = 0; i < rows.length; i++) h.push(extSummaryRowHTML(rows[i]));
    h.push('</tbody></table></div></div>');
    return h.join('');
  }

  function fmtYuan2(v) { return isNum(v) ? '¥' + v.toFixed(2) : '—'; }
  function fmtNum(v, withPlus) {
    if (!isNum(v)) return '—';
    var abs = Math.abs(v);
    var body;
    if (abs >= 1000) body = fmtInt(abs);
    else if (Math.abs(abs - Math.round(abs)) > 0.005) body = abs.toFixed(2);
    else body = String(Math.round(abs));
    if (v < 0) return '-' + body;
    return withPlus && v > 0 ? '+' + body : body;
  }

  /**
   * 同口径对照（两张表：单式 2 元 / 7+2 复式 28 元）。
   * 期号自动取「最新已开奖期」，每期开奖后自动生成，无需人工登记：
   *   ① 本站引擎行 = 用该期之前的数据现算推荐，再按该期真实开奖结算（即当期推荐的实战结算）；
   *   ② 第三方行 = data/external.js 中恰好登记了该期的条目；
   *   ③ 随机期望行 = 概率模型长期平均。
   */
  function renderExternalSummary(list) {
    var lastIndex = list.length - 1;
    var draw = list[lastIndex];
    var issue = draw.issue;
    var items = getExternalItems().filter(function (it) { return it && it.issue === issue; });
    var model = probabilityModel(list);
    var replay = engineReplayForIssue(list, lastIndex, issue);
    var rec = replay.rec;
    var engineLabel = replay.source === 'engine' ? '引擎 v' + esc((getEngine() && getEngine().VERSION) || '1.0') : '本地兜底';
    var html = [];
    html.push('<div class="ext-summary">');
    html.push('<h3>同口径对照 · 第 ' + esc(issue) + ' 期 <span class="ext-auto-tag">最新已开奖期 · 自动生成</span></h3>');
    var tables = [];

    // —— 单式 2 元 ——
    var singleRows = [];
    var es = settleSingle(rec.single.red, rec.single.blue, draw);
    singleRows.push({
      cls: 'ext-row-engine', label: '本站引擎回放', sub: engineLabel + ' · 仅用该期前数据',
      numbers: miniBalls(rec.single.red, rec.single.blue),
      red: es.hits + '/6', blue: es.blueHit ? '命中' : '未中',
      invest: '2', base: fmtNum(es.payout), promo: '—', total: fmtNum(es.payout), pnl: es.pnl
    });
    for (var i = 0; i < items.length; i++) {
      var item = items[i];
      if (!item.single || !validRed(item.single.red, 6)) continue;
      var ts = settleSingle(item.single.red, item.single.blue, draw);
      singleRows.push({
        cls: 'ext-row-other', label: item.label || '第三方登记', sub: 'data/external.js 登记簿',
        numbers: miniBalls(item.single.red, item.single.blue),
        red: ts.hits + '/6', blue: ts.blueHit ? '命中' : '未中',
        invest: '2', base: fmtNum(ts.payout), promo: '—', total: fmtNum(ts.payout), pnl: ts.pnl
      });
    }
    var randomSinglePnl = model.evPer2 - 2;
    singleRows.push({
      cls: 'ext-row-random', label: '随机期望', sub: '概率模型 · 长期平均',
      numbers: '<span class="muted">6 红 + 1 蓝 随机</span>',
      red: '1.09/6', blue: '6.25%', invest: '2',
      base: fmtNum(model.evPer2), promo: '—', total: fmtNum(model.evPer2), pnl: randomSinglePnl
    });
    tables.push(extTableBlockHTML('单式 · 2 元', '1 注 6 红 + 1 蓝', singleRows));

    // —— 7+2 复式 28 元 ——
    var sevenRows = [];
    var sv = settleSevenTwo(rec.sevenTwo, draw, issue);
    sevenRows.push({
      cls: 'ext-row-engine', label: '本站引擎回放', sub: engineLabel + ' · 仅用该期前数据',
      numbers: miniBallsMulti(rec.sevenTwo.red, rec.sevenTwo.blue),
      red: sv.redHits + '/7', blue: sv.blueMatched + '/2',
      invest: String(sv.invest), base: fmtNum(sv.base),
      promo: sv.promoExtra > 0 ? fmtNum(sv.promoExtra, true) : '0',
      total: fmtNum(sv.total), pnl: sv.pnl
    });
    for (var j = 0; j < items.length; j++) {
      var it2 = items[j];
      if (!it2.sevenTwo || !Array.isArray(it2.sevenTwo.red) || it2.sevenTwo.red.length !== 7) continue;
      var tv = settleSevenTwo(it2.sevenTwo, draw, issue);
      sevenRows.push({
        cls: 'ext-row-other', label: it2.label || '第三方登记', sub: 'data/external.js 登记簿',
        numbers: miniBallsMulti(it2.sevenTwo.red, it2.sevenTwo.blue || []),
        red: tv.redHits + '/7', blue: tv.blueMatched + '/2',
        invest: String(tv.invest), base: fmtNum(tv.base),
        promo: tv.promoExtra > 0 ? fmtNum(tv.promoExtra, true) : '0',
        total: fmtNum(tv.total), pnl: tv.pnl
      });
    }
    var p6 = model.tiers[5].prob;
    var base7 = 14 * model.evPer2;
    var promo7 = isPromoIssue(issue) ? 14 * p6 * 5 : 0;
    var total7 = base7 + promo7;
    var pnl7 = total7 - 28;
    sevenRows.push({
      cls: 'ext-row-random', label: '随机期望', sub: '概率模型 · 长期平均',
      numbers: '<span class="muted">7 红 + 2 蓝 随机</span>',
      red: (7 * 6 / RED_TOTAL).toFixed(2) + '/7', blue: (2 / BLUE_TOTAL * 100).toFixed(1) + '%',
      invest: '28', base: fmtNum(base7), promo: promo7 > 0 ? fmtNum(promo7) : '—',
      total: fmtNum(total7), pnl: pnl7
    });
    tables.push(extTableBlockHTML('7+2 复式 · 28 元', '14 注；派奖期单票 ≥20 元可参与六等奖翻番', sevenRows));

    html.push('<div class="ext-tables">' + tables.join('') + '</div>');
    html.push('<p class="ext-note">本站引擎行每期开奖后自动生成，即本站当期推荐的实战结算；第三方行来自 data/external.js 登记簿。随机期望：单式红球 6×6/33≈1.09、蓝球 1/16=6.25%；7+2 红球 7×6/33≈1.27、蓝球 2/16=12.5%，基础期望 = 14 × 每注期望 ¥' + model.evPer2.toFixed(2) + '，派奖加奖期望 = 14 × 六等奖概率 × 5 元。单期样本不具统计意义，请勿据此评判模型能力。</p>');
    html.push('</div>');
    return html.join('');
  }

  function renderExternal(list) {
    var panel = $('externalPanel');
    if (!panel) return;
    list = Array.isArray(list) && list.length ? list : getDraws();
    var items = getExternalItems();
    var indexByIssue = {};
    for (var d = 0; d < list.length; d++) indexByIssue[list[d].issue] = d;
    var html = [];
    // 第三方登记卡片: 有登记才显示; 登记簿为空时只给一行轻提示, 对照表仍照常输出
    if (items.length) {
      var ext = window.__EXT__;
      if (ext && ext.updatedAt) {
        html.push('<p class="ext-updated">登记簿更新：' + esc(fmtDateTime(ext.updatedAt)) + (ext.note ? ' · ' + esc(ext.note) : '') + '</p>');
      }
      for (var i = 0; i < items.length; i++) {
        var item = items[i];
        if (!item || !item.issue) continue;
        var di = indexByIssue[item.issue];
        var draw = (di === undefined) ? null : list[di];
        html.push(renderExternalItem(item, draw, list));
      }
    } else {
      html.push('<p class="ext-updated muted">第三方登记簿当前为空（历史登记已按需清退）。如需登记其他 AI / 他人的号码，往 <code>data/external.js</code> 的 items 里添加即可，与本站推荐同口径结算。</p>');
    }
    // 两张同口径对照表始终按「最新已开奖期」自动生成（开奖后自动切换期号）: 本站发布号码 vs 随机期望
    if (list.length) html.push(renderExternalSummary(list));
    panel.innerHTML = html.join('');
  }


  // ================================================================
  // 十七、交互：toast / 复制 / 主题 / 刷新 / 引擎重试
  // ================================================================
  var toastTimer = null;

  function toast(message, kind) {
    var el = $('toast');
    if (!el) return;
    el.className = 'toast toast--show' + (kind ? ' toast--' + kind : '');
    el.innerHTML = '<span class="toast-dot" aria-hidden="true"></span><span class="toast-text">' + esc(message) + '</span>';
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.className = 'toast'; }, 2600);
  }

  function markCopied(btn) {
    if (!btn) return;
    var label = btn.getAttribute('data-label') || '复制';
    var span = btn.querySelector ? btn.querySelector('.btn-label') : null;
    btn.classList.add('is-copied');
    if (span) span.textContent = '已复制 ✓';
    setTimeout(function () {
      btn.classList.remove('is-copied');
      if (span) span.textContent = label;
    }, 1800);
  }

  function showCopyDialog(text) {
    var dlg = $('copyDialog');
    if (!dlg) return;
    var ta = $('copyDialogText');
    dlg.hidden = false;
    if (ta) {
      ta.value = text;
      ta.focus();
      if (ta.select) ta.select();
    }
  }

  function hideCopyDialog() {
    var dlg = $('copyDialog');
    if (dlg) dlg.hidden = true;
  }

  function fallbackCopy(text, success, manual) {
    try {
      var ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.top = '-1000px';
      ta.style.left = '-1000px';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.focus();
      ta.select();
      if (ta.setSelectionRange) ta.setSelectionRange(0, text.length);
      var ok = false;
      try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
      document.body.removeChild(ta);
      if (ok) success(); else manual();
    } catch (e2) {
      manual();
    }
  }

  function copyText(text, btn) {
    if (!text) return;
    var success = function () { markCopied(btn); toast('已复制到剪贴板', 'ok'); };
    var manual = function () { showCopyDialog(text); toast('自动复制被浏览器阻止，请手动复制', 'warn'); };
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      try {
        navigator.clipboard.writeText(text).then(success, function () { fallbackCopy(text, success, manual); });
        return;
      } catch (e) { /* 继续降级 */ }
    }
    fallbackCopy(text, success, manual);
  }

  function closest(el, sel) {
    while (el && el.nodeType === 1) {
      if (typeof el.matches === 'function' && el.matches(sel)) return el;
      el = el.parentNode;
    }
    return null;
  }

  function updateThemeIcon() {
    var btn = $('themeBtn');
    if (!btn) return;
    var dark = currentTheme() === 'dark';
    btn.setAttribute('aria-label', dark ? '切换到浅色主题' : '切换到深色主题');
    btn.innerHTML = dark
      ? '<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="4.2"/><path d="M12 2v2M12 20v2M2 12h2M20 12h2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M19.1 4.9l-1.4 1.4M6.3 17.7l-1.4 1.4"/></svg>'
      : '<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3a9 9 0 1 0 9 9 7 7 0 0 1-9-9Z"/></svg>';
  }

  function setTheme(theme) {
    document.documentElement.setAttribute('data-theme', theme === 'light' ? 'light' : 'dark');
    try { localStorage.setItem(THEME_KEY, theme); } catch (e) { /* file:// 下可能不可用 */ }
    updateThemeIcon();
    if (state.stats) {
      safe('图表', function () { renderCharts(state.stats); });
    }
  }

  function disableBtn(btn, busy) {
    if (!btn) return;
    btn.disabled = !!busy;
    if (busy) btn.classList.add('is-busy'); else btn.classList.remove('is-busy');
  }

  function refreshData() {
    var btn = $('refreshBtn');
    var prev = getRaw() ? getRaw().updatedAt : '';
    disableBtn(btn, true);
    var finished = false;
    var script = document.createElement('script');
    script.src = 'data/history.js?t=' + Date.now();
    script.async = true;
    var done = function () {
      if (finished) return;
      finished = true;
      disableBtn(btn, false);
    };
    script.onload = function () {
      if (finished) return;
      try {
        if (!getRaw()) throw new Error('数据为空');
        state.rulesCacheKey = '';
        renderAll();
        var same = prev && getRaw().updatedAt === prev;
        toast(same ? '已是最新数据（' + fmtDateTime(getRaw().updatedAt) + '）' : '数据已更新至 ' + fmtDateTime(getRaw().updatedAt), same ? 'info' : 'ok');
        done();
        // 数据刷新后同时尝试重载引擎（带时间戳，避免缓存），保证推荐与命中追踪用最新逻辑重算
        loadEngine(true, true);
      } catch (e) {
        toast('数据刷新失败：' + (e && e.message ? e.message : e), 'err');
        done();
      }
    };
    script.onerror = function () {
      toast('刷新失败：无法读取 data/history.js（file:// 下请确认文件存在）', 'err');
      done();
    };
    document.head.appendChild(script);
    setTimeout(function () {
      if (!finished) {
        toast('刷新超时，请检查数据文件后重试', 'err');
        done();
      }
    }, 8000);
  }

  function loadEngine(force, silent) {
    if (!force && window.SSQEngine) return;
    if (state.engineTries > 12) return;
    state.engineTries++;
    var prevVersion = window.SSQEngine && window.SSQEngine.VERSION ? window.SSQEngine.VERSION : '';
    var script = document.createElement('script');
    script.src = 'assets/engine.js?t=' + Date.now();
    script.async = true;
    script.onload = function () {
      if (!window.SSQEngine) return;
      var list = getDraws();
      if (!list.length) return;
      safe('推荐', function () {
        var stats = computeLocalStats(list);
        renderRecommendation(list, stats);
      });
      safe('命中追踪', function () { renderHitTrack(list); });
      safe('跨模型对照', function () { renderExternal(list); });
      safe('规则模式', function () { state.rulesCacheKey = ''; renderRulesMode(list); });
      safe('回测', function () { renderBacktest(); });
      if (!silent) {
        var v = window.SSQEngine.VERSION || '';
        toast(prevVersion && v && prevVersion !== v ? '计算引擎已更新至 v' + v + '，推荐已重算' : '计算引擎已加载，推荐已更新', 'ok');
      }
    };
    script.onerror = function () { /* 引擎还在生成中，静默等待 */ };
    document.head.appendChild(script);
  }

  // ================================================================
  // 十八、初始化与全局暴露
  // ================================================================
  function safe(label, fn) {
    try {
      fn();
    } catch (e) {
      if (typeof console !== 'undefined' && console.error) console.error('[' + label + '] 渲染失败:', e);
    }
  }

  function updateHeader() {
    var raw = getRaw();
    var updated = raw ? raw.updatedAt : '';
    var chip = $('updateChipText');
    var latestIssue = getDraws().length ? getDraws()[getDraws().length - 1].issue : '';
    if (chip) chip.textContent = updated ? ('第 ' + latestIssue + ' 期 · 更新 ' + fmtDateTime(updated).slice(5)) : '数据未加载';
    var chipBox = $('updateChip');
    if (chipBox && updated) chipBox.setAttribute('title', '数据文件更新时间：' + updated + '（UTC）');
    var footerUpdated = $('footerUpdated');
    if (footerUpdated) footerUpdated.textContent = '数据更新时间：' + (updated ? fmtDateTime(updated) + '（本地时间）' : '—');
    var footerCount = $('footerCount');
    if (footerCount) footerCount.textContent = getDraws().length;
  }

  function renderAll() {
    var list = getDraws();
    if (!list.length) {
      renderNoData();
      return;
    }
    var stats = computeLocalStats(list);
    state.stats = stats;
    safe('最新开奖', function () { renderLatest(list); });
    safe('倒计时', function () { renderCountdown(); });
    safe('推荐', function () { renderRecommendation(list, stats); });
    safe('规则模式', function () { renderRulesMode(list); });
    safe('数据表', function () { setupTable(list); });
    safe('图表', function () { renderCharts(stats); });
    safe('概率', function () { renderProbability(stats); });
    safe('吉林', renderJilin);
    safe('归档', function () { renderArchive(list); });
    safe('命中追踪', function () { renderHitTrack(list); });
    safe('跨模型对照', function () { renderExternal(list); });
    updateHeader();
  }

  function renderNoData() {
    var ids = ['latestPanel', 'countdownPanel', 'schedulePanel', 'recSingle', 'recSeven', 'hitTrackPanel', 'probTable', 'probSide', 'probNotes', 'probBacktest'];
    var message = '<div class="empty-state"><h2>开奖数据未加载</h2><p>未检测到 <code>window.__SSQ_DATA__</code>。请确认 <code>data/history.js</code> 与 <code>index.html</code> 在同一目录下，然后点击右上角「刷新数据」。</p></div>';
    for (var i = 0; i < ids.length; i++) {
      var el = $(ids[i]);
      if (el) el.innerHTML = message;
    }
    var rp = $('rulesReplayPanel');
    if (rp) rp.innerHTML = '<div class="card rules-card"><div class="empty-state"><p>数据加载后显示三模式并排回放。</p></div></div>';
    var g = $('jilinGrid');
    if (g) g.innerHTML = '<article class="card jl-card"><div class="empty-state"><p>数据加载后显示。</p></div></article>';
    var a = $('archiveList');
    if (a) a.innerHTML = '<article class="card"><div class="empty-state"><p>数据加载后显示。</p></div></article>';
    var tbody = $('drawTableBody');
    if (tbody) tbody.innerHTML = '<tr><td colspan="8" class="empty-cell">数据未加载。</td></tr>';
  }

  function bindEvents() {
    document.addEventListener('click', function (e) {
      var t = e.target;
      var copyBtn = closest(t, '[data-copy]');
      if (copyBtn) {
        copyText(copyBtn.getAttribute('data-copy'), copyBtn);
        return;
      }
      var modeBtn = closest(t, '[data-mode]');
      if (modeBtn) {
        setMode(modeBtn.getAttribute('data-mode'));
        return;
      }
      var actionBtn = closest(t, '[data-action]');
      if (actionBtn) {
        var action = actionBtn.getAttribute('data-action');
        actionBtn.disabled = true;
        if (action === 'retry-engine') loadEngine(true);
        else if (action === 'retry-rules') loadRulesEngine(true);
        setTimeout(function () { actionBtn.disabled = false; }, 1500);
        return;
      }
      if (closest(t, '#copyDialogClose') || (t && t.id === 'copyDialog')) {
        hideCopyDialog();
        return;
      }
      var themeBtn = closest(t, '#themeBtn');
      if (themeBtn) {
        setTheme(currentTheme() === 'dark' ? 'light' : 'dark');
        return;
      }
      var refreshBtn = closest(t, '#refreshBtn');
      if (refreshBtn) {
        refreshData();
        return;
      }
    });

    document.addEventListener('change', function (e) {
      if (e.target && e.target.id === 'yearFilter') {
        state.table.year = e.target.value || '';
        safe('数据表', applyTableFilter);
      }
    });

    var search = $('drawSearch');
    if (search) {
      var timer = null;
      search.addEventListener('input', function () {
        if (timer) clearTimeout(timer);
        timer = setTimeout(function () {
          state.table.q = search.value || '';
          safe('数据表', applyTableFilter);
        }, 160);
      });
    }

    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') hideCopyDialog();
    });
  }

  function init() {
    state.mode = readStoredMode();
    updateThemeIcon();
    safe('事件绑定', bindEvents);
    if (!getRaw()) {
      renderNoData();
      return;
    }
    renderAll();
    if (state.countdownTimer) clearInterval(state.countdownTimer);
    state.countdownTimer = setInterval(tickCountdown, 1000);
    // 引擎可能晚于本页完成：先等 2.5s 尝试一次，再在 9s 时补一次（不阻塞首屏）
    if (!getEngine()) {
      state.engineTimer = setTimeout(function () { loadEngine(false); }, 2500);
      setTimeout(function () { if (!getEngine()) loadEngine(false); }, 9000);
    }
    // 规则引擎可能晚于本页完成：3s / 10s 各尝试一次（不阻塞首屏）
    if (!window.SSQRules) {
      setTimeout(function () { if (!window.SSQRules) loadRulesEngine(false); }, 3000);
      setTimeout(function () { if (!window.SSQRules) loadRulesEngine(false); }, 10000);
    }
  }

  // 供 index.html 之外的测试脚本 / 控制台调试使用（不参与页面渲染）
  window.__SSQApp = {
    version: '1.0.0',
    computeLocalStats: computeLocalStats,
    probabilityModel: probabilityModel,
    localRecommend: localRecommend,
    getRecommendation: getRecommendation,
    getPromo: getPromo,
    getExternalItems: getExternalItems,
    settleSingle: settleSingle,
    settleSevenTwo: settleSevenTwo,
    isPromoIssue: isPromoIssue,
    renderExternal: renderExternal,
    renderExternalSummary: renderExternalSummary,
    MODE_ORDER: MODE_ORDER,
    MODE_META: MODE_META,
    RULES_META: RULES_META,
    normalizeModeRec: normalizeModeRec,
    archiveModeRec: archiveModeRec,
    getPublishedRec: getPublishedRec,
    getModeRecommendation: getModeRecommendation,
    getModeRecForIssue: getModeRecForIssue,
    localRulesRecommend: localRulesRecommend,
    localRulesScan: localRulesScan,
    localRulesBlues: localRulesBlues,
    ruleContext: ruleContext,
    ruleStatuses: ruleStatuses,
    fallbackRuleIds: fallbackRuleIds,
    decorateRulesWithFallback: decorateRulesWithFallback,
    shapeOfRed: shapeOfRed,
    randomRecForIndex: randomRecForIndex,
    computeRulesRow: computeRulesRow,
    summarizeRulesRows: summarizeRulesRows,
    normalizeRuleBacktest: normalizeRuleBacktest,
    rulesSummaryHTML: rulesSummaryHTML,
    renderRulesMode: renderRulesMode,
    setMode: setMode,
    computeHitTrack: computeHitTrack,
    prizeLevel: prizeLevel,
    payoutFor: payoutFor,
    nextDrawAt: nextDrawAt,
    nextDraws: nextDraws,
    nextIssueAfter: nextIssueAfter,
    formatSingle: formatSingle,
    formatRed: formatRed,
    comboLines: comboLines,
    normalizeCombos: normalizeCombos,
    normalizePeriods: normalizePeriods,
    vBarChart: vBarChart,
    hBarChart: hBarChart,
    lineChart: lineChart,
    heatGridHTML: heatGridHTML,
    fmtMoney: fmtMoney,
    fmtWan: fmtWan,
    fmtPct: fmtPct,
    fmtInt: fmtInt,
    fmtDateTime: fmtDateTime,
    renderAll: renderAll,
    refreshData: refreshData,
    loadEngine: loadEngine
  };

  if (typeof document !== 'undefined' && typeof window !== 'undefined') {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', init);
    } else {
      init();
    }
  }
})();
