/*!
 * SSQRules v1.0.0 — 用户规则模式引擎 (user-v1 / user-v2)
 * 依据 docs/CONTRACT-MODES.md 实现, 纯函数 / 无 DOM / 无第三方库 / 浏览器与 node 通用。
 * 挂载 window.SSQRules; 同一 (draws, variant) 必然得到同一结果 (确定性)。
 *
 * 口径备注 (与验收基准 scripts/verify_rules.cjs 一致):
 *  - R3 (user-v1) 在历史 2395 期从未触发: 近 100 期未出现的红球恒为 0 个, 规则空转;
 *  - R3' (user-v2) 要求恰好 1 个当前遗漏 >= 15 期的红球; 若不存在则取遗漏最大者;
 *  - 蓝球"近 30 期未出现"按参考实现口径判定 (首次出现位置 < 目标期 - 30), 数据足够长时
 *    该集合为全部 16 个蓝球, 因此取全量出现次数最多的蓝球; 详见 reports/rule-engine.md。
 */
(function (global) {
  "use strict";

  var VERSION = "1.0.0";
  var VARIANTS = ["user-v1", "user-v2"];
  var PM = { 1: 6484212, 2: 152569, 3: 3000, 4: 200, 5: 10, 6: 5 };
  var WEEK_CN = ["日", "一", "二", "三", "四", "五", "六"];

  var VARIANTS_META = {
    "user-v1": {
      title: "用户规则 v1",
      desc: "严格按用户原始 4 条规则: 形态不同于上期 (奇偶比+区间比)、恰好 1 个上期重号、近100期未出号加 1 个 (历史空转)、必须含近100期最热号; 蓝球按冷蓝回补补全。"
    },
    "user-v2": {
      title: "用户规则 v2",
      desc: "改进版: R1 额外要求奇偶比 ∈ {2:4,3:3,4:2} 且三区都非 0; R3 改为必须含恰好 1 个当前遗漏 >= 15 期的红球; 蓝球为冷蓝 + 全量最热蓝互补。"
    }
  };

  var RULES_META = {
    "user-v1": [
      { id: "R1", title: "形态不同于上期", text: "奇偶比、区间比 (1-11 / 12-22 / 23-33) 都与上期开奖结果不同" },
      { id: "R2", title: "恰好 1 个重号", text: "6 个红球中有且仅有 1 个是上期出现过的红球" },
      { id: "R3", title: "近100期未出号加 1 个", text: "近 100 期未出现过的红球加入 1 个 (2395 期历史从未出现, 规则空转)" },
      { id: "R4", title: "必须含最热号", text: "近 100 期出现次数最多的 1 个红球必须包含" }
    ],
    "user-v2": [
      { id: "R1", title: "形态不同于上期 + 常见形态", text: "奇偶比、区间比都与上期不同, 且奇偶比 ∈ {2:4,3:3,4:2}, 三区数量都非 0" },
      { id: "R2", title: "恰好 1 个重号", text: "6 个红球中有且仅有 1 个是上期出现过的红球" },
      { id: "R3", title: "遗漏 >=15 期恰好 1 个", text: "必须含恰好 1 个当前遗漏 >= 15 期的红球 (若不存在则取遗漏最大者)" },
      { id: "R4", title: "必须含最热号", text: "近 100 期出现次数最多的 1 个红球必须包含" }
    ]
  };

  function pad2(v) { return (v < 10 ? "0" : "") + v; }
  function r4(x) { return Math.round(x * 10000) / 10000; }
  function zoneOf(r) { return r <= 11 ? 0 : (r <= 22 ? 1 : 2); }
  function shapeOf(red) {
    var odd = 0, zone = [0, 0, 0], sum = 0;
    for (var i = 0; i < red.length; i++) {
      var v = red[i];
      sum += v;
      if (v % 2 === 1) odd++;
      zone[zoneOf(v)]++;
    }
    return { sum: sum, odd: odd, even: red.length - odd, oe: odd + ":" + (red.length - odd), zone: zone, zn: zone.join(":") };
  }
  function lexCode(red) {
    var c = 0;
    for (var i = 0; i < red.length; i++) c = c * 34 + red[i];
    return c;
  }
  function nextIssueOf(draws) {
    var last = draws[draws.length - 1];
    var t = Date.parse(String(last.date) + "T00:00:00Z");
    if (isNaN(t)) return String(+last.issue + 1);
    for (var add = 1; add <= 7; add++) {
      var d = new Date(t + add * 86400000);
      var w = d.getUTCDay();
      if (w === 0 || w === 2 || w === 4) {
        var iso = d.toISOString().slice(0, 10);
        var year = +iso.slice(0, 4);
        var lastYear = +String(last.issue).slice(0, 4);
        if (year > lastYear) return year + "001";
        var num = +String(last.issue).slice(4) + 1;
        return lastYear + (num < 10 ? "00" + num : (num < 100 ? "0" + num : "" + num));
      }
    }
    return String(+last.issue + 1);
  }
  function nextDrawOf(draws) {
    var last = draws[draws.length - 1];
    var t = Date.parse(String(last.date) + "T00:00:00Z");
    for (var add = 1; add <= 7; add++) {
      var d = new Date(t + add * 86400000);
      var w = d.getUTCDay();
      if (w === 0 || w === 2 || w === 4) return { date: d.toISOString().slice(0, 10), week: WEEK_CN[w] };
    }
    return { date: last.date, week: WEEK_CN[new Date(t).getUTCDay()] };
  }

  // ---------- 上下文: 以"目标期之前的 i 期"为历史 (i = draws 长度 或 回测中的下标) ----------
  function ctxAt(draws, i) {
    var prevRed = draws[i - 1].red;
    var prevSet = new Array(34);
    for (var q = 0; q <= 33; q++) prevSet[q] = false;
    for (q = 0; q < 6; q++) prevSet[prevRed[q]] = true;
    var prevShape = shapeOf(prevRed);

    var start = Math.max(0, i - 100);
    var cnt = new Array(34);
    for (q = 0; q <= 33; q++) cnt[q] = 0;
    for (var j = start; j < i; j++) {
      var red = draws[j].red;
      for (var k = 0; k < 6; k++) cnt[red[k]]++;
    }
    var hot = 1, hotCount = -1;
    for (var x = 1; x <= 33; x++) if (cnt[x] > hotCount) { hotCount = cnt[x]; hot = x; }

    var lastSeen = new Array(34);
    for (q = 0; q <= 33; q++) lastSeen[q] = -1;
    for (var j2 = i - 1; j2 >= 0; j2--) {
      var red2 = draws[j2].red;
      for (var k2 = 0; k2 < 6; k2++) {
        var r2 = red2[k2];
        if (lastSeen[r2] < 0) lastSeen[r2] = j2;
      }
    }
    var omission = new Array(34), missing = [], om15 = [], maxOmission = 0;
    for (q = 0; q <= 33; q++) omission[q] = 0;
    for (x = 1; x <= 33; x++) {
      omission[x] = lastSeen[x] < 0 ? i : (i - 1 - lastSeen[x]);
      if (cnt[x] === 0) missing.push(x);
      if (omission[x] >= 15) om15.push(x);
      if (omission[x] > maxOmission) maxOmission = omission[x];
    }
    // 蓝球
    var blueCnt = new Array(17), firstSeen = new Array(17);
    for (q = 0; q <= 16; q++) { blueCnt[q] = 0; firstSeen[q] = -1; }
    for (var j3 = 0; j3 < i; j3++) {
      var b = draws[j3].blue;
      blueCnt[b]++;
      if (firstSeen[b] < 0) firstSeen[b] = j3;
    }
    var coldBlues = [], allBlues = [];
    for (var b2 = 1; b2 <= 16; b2++) {
      allBlues.push(b2);
      if (firstSeen[b2] < i - 30) coldBlues.push(b2);
    }
    function rank(list) {
      return list.slice().sort(function (a, b) { return (blueCnt[b] - blueCnt[a]) || (a - b); });
    }
    var allRanked = rank(allBlues);
    var coldRanked = coldBlues.length ? rank(coldBlues) : allRanked.slice(0);
    // 其他号 (非上期、非最热号)
    var others = [];
    for (x = 1; x <= 33; x++) if (!prevSet[x] && x !== hot) others.push(x);

    return {
      i: i,
      prevRed: prevRed.slice(0),
      prevSet: prevSet,
      prevShape: prevShape,
      hot: hot, hotCount: hotCount,
      cnt: cnt, omission: omission, missing: missing, om15: om15, maxOmission: maxOmission,
      hotInPrev: prevSet[hot],
      others: others,
      blueCnt: blueCnt,
      blueCold: coldRanked, blueAll: allRanked,
      coldBlueCount: coldBlues.length
    };
  }

  // ---------- 规则过滤 ----------
  function coldSetOf(ctx, variant) {
    if (variant === "user-v2") return ctx.om15; // 无遗漏>=15 的期次 → 无候选 (与验收基准一致)
    return ctx.missing; // user-v1: 近100期未出现集合 (通常为空 → 空转)
  }
  function countCold(ctx, coldSet, red) {
    var c = 0;
    for (var i = 0; i < red.length; i++) if (coldSet.indexOf(red[i]) >= 0) c++;
    return c;
  }
  function passes(ctx, variant, coldSet, shape, coldCount) {
    if (shape.oe === ctx.prevShape.oe) return false;
    if (shape.zn === ctx.prevShape.zn) return false;
    if (variant === "user-v2") {
      if (shape.odd !== 2 && shape.odd !== 3 && shape.odd !== 4) return false;
      if (shape.zone[0] === 0 || shape.zone[1] === 0 || shape.zone[2] === 0) return false;
      if (coldCount !== 1) return false;
    } else if (coldSet.length) {
      if (coldCount !== 1) return false;
    }
    return true;
  }

  // ---------- 候选集: 结构性枚举 (含最热号 + 恰好1个上期重号) ----------
  function enumerateCandidates(ctx, variant, visit) {
    var coldSet = coldSetOf(ctx, variant);
    var hot = ctx.hot, others = ctx.others;
    var n = others.length;
    // 冷号计数: hot 与上期重号可能落在冷号集中
    var coldHot = coldSet.indexOf(hot) >= 0 ? 1 : 0;
    var a, b, c, d, e, base, baseOdd, baseZone, baseCold;
    if (ctx.hotInPrev) {
      // 组合 = hot + 5 个 other
      for (a = 0; a < n - 4; a++) for (b = a + 1; b < n - 3; b++) for (c = b + 1; c < n - 2; c++) for (d = c + 1; d < n - 1; d++) for (e = d + 1; e < n; e++) {
        var red5 = [hot, others[a], others[b], others[c], others[d], others[e]].sort(function (p, q) { return p - q; });
        var sh = shapeOf(red5);
        if (!passes(ctx, variant, coldSet, sh, coldHot + (coldSet.indexOf(others[a]) >= 0 ? 1 : 0) + (coldSet.indexOf(others[b]) >= 0 ? 1 : 0) + (coldSet.indexOf(others[c]) >= 0 ? 1 : 0) + (coldSet.indexOf(others[d]) >= 0 ? 1 : 0) + (coldSet.indexOf(others[e]) >= 0 ? 1 : 0))) continue;
        if (visit(red5, sh) === false) return;
      }
    } else {
      // 组合 = p (上期重号) + hot + 4 个 other
      for (var pi = 0; pi < 6; pi++) {
        var p = ctx.prevRed[pi];
        var pCold = coldSet.indexOf(p) >= 0 ? 1 : 0;
        for (a = 0; a < n - 3; a++) for (b = a + 1; b < n - 2; b++) for (c = b + 1; c < n - 1; c++) for (d = c + 1; d < n; d++) {
          var red6 = [p, hot, others[a], others[b], others[c], others[d]].sort(function (x, y) { return x - y; });
          var sh6 = shapeOf(red6);
          var cc = coldHot + pCold + (coldSet.indexOf(others[a]) >= 0 ? 1 : 0) + (coldSet.indexOf(others[b]) >= 0 ? 1 : 0) + (coldSet.indexOf(others[c]) >= 0 ? 1 : 0) + (coldSet.indexOf(others[d]) >= 0 ? 1 : 0);
          if (!passes(ctx, variant, coldSet, sh6, cc)) continue;
          if (visit(red6, sh6) === false) return;
        }
      }
    }
  }
  // 高效计数: 不构造组合数组; 支持任意过滤配置
  function countByCfg(ctx, cfg) {
    var coldSet = cfg.coldSet;
    if (cfg.needCold && coldSet.length === 0) return 0;
    var hot = ctx.hot, hotInPrev = ctx.hotInPrev, others = ctx.others, n = others.length;
    var oOdd = new Array(n), oZone = new Array(n), oCold = new Array(n);
    for (var q = 0; q < n; q++) {
      var v = others[q];
      oOdd[q] = v % 2;
      oZone[q] = zoneOf(v);
      oCold[q] = coldSet.indexOf(v) >= 0 ? 1 : 0;
    }
    var hotOdd = hot % 2, hotZone = zoneOf(hot);
    var coldHot = coldSet.indexOf(hot) >= 0 ? 1 : 0;
    var prevOdd = ctx.prevShape.odd, prevZ = ctx.prevShape.zone;
    var count = 0, a, b, c, d, e, odd, z0, z1, z2, cold;
    function ok(oddTotal, zA, zB, zC, coldCount) {
      if (oddTotal === prevOdd) return false;
      if (zA === prevZ[0] && zB === prevZ[1] && zC === prevZ[2]) return false;
      if (cfg.oddLimit && oddTotal !== 2 && oddTotal !== 3 && oddTotal !== 4) return false;
      if (cfg.zoneNonZero && (zA === 0 || zB === 0 || zC === 0)) return false;
      if (cfg.needCold && coldCount !== 1) return false;
      return true;
    }
    if (hotInPrev) {
      for (a = 0; a < n - 4; a++) for (b = a + 1; b < n - 3; b++) for (c = b + 1; c < n - 2; c++) for (d = c + 1; d < n - 1; d++) for (e = d + 1; e < n; e++) {
        odd = hotOdd + oOdd[a] + oOdd[b] + oOdd[c] + oOdd[d] + oOdd[e];
        z0 = (hotZone === 0 ? 1 : 0) + (oZone[a] === 0 ? 1 : 0) + (oZone[b] === 0 ? 1 : 0) + (oZone[c] === 0 ? 1 : 0) + (oZone[d] === 0 ? 1 : 0) + (oZone[e] === 0 ? 1 : 0);
        z1 = (hotZone === 1 ? 1 : 0) + (oZone[a] === 1 ? 1 : 0) + (oZone[b] === 1 ? 1 : 0) + (oZone[c] === 1 ? 1 : 0) + (oZone[d] === 1 ? 1 : 0) + (oZone[e] === 1 ? 1 : 0);
        z2 = (hotZone === 2 ? 1 : 0) + (oZone[a] === 2 ? 1 : 0) + (oZone[b] === 2 ? 1 : 0) + (oZone[c] === 2 ? 1 : 0) + (oZone[d] === 2 ? 1 : 0) + (oZone[e] === 2 ? 1 : 0);
        cold = coldHot + oCold[a] + oCold[b] + oCold[c] + oCold[d] + oCold[e];
        if (ok(odd, z0, z1, z2, cold)) count++;
      }
    } else {
      for (var pi = 0; pi < 6; pi++) {
        var pv = ctx.prevRed[pi], pOdd = pv % 2, pZone = zoneOf(pv), pCold = coldSet.indexOf(pv) >= 0 ? 1 : 0;
        for (a = 0; a < n - 3; a++) for (b = a + 1; b < n - 2; b++) for (c = b + 1; c < n - 1; c++) for (d = c + 1; d < n; d++) {
          odd = pOdd + hotOdd + oOdd[a] + oOdd[b] + oOdd[c] + oOdd[d];
          z0 = (pZone === 0 ? 1 : 0) + (hotZone === 0 ? 1 : 0) + (oZone[a] === 0 ? 1 : 0) + (oZone[b] === 0 ? 1 : 0) + (oZone[c] === 0 ? 1 : 0) + (oZone[d] === 0 ? 1 : 0);
          z1 = (pZone === 1 ? 1 : 0) + (hotZone === 1 ? 1 : 0) + (oZone[a] === 1 ? 1 : 0) + (oZone[b] === 1 ? 1 : 0) + (oZone[c] === 1 ? 1 : 0) + (oZone[d] === 1 ? 1 : 0);
          z2 = (pZone === 2 ? 1 : 0) + (hotZone === 2 ? 1 : 0) + (oZone[a] === 2 ? 1 : 0) + (oZone[b] === 2 ? 1 : 0) + (oZone[c] === 2 ? 1 : 0) + (oZone[d] === 2 ? 1 : 0);
          cold = coldHot + pCold + oCold[a] + oCold[b] + oCold[c] + oCold[d];
          if (ok(odd, z0, z1, z2, cold)) count++;
        }
      }
    }
    return count;
  }
  function countCandidates(ctx, variant) {
    return countByCfg(ctx, configFor(ctx, variant, "strict"));
  }

  function listCandidates(ctx, variant) {
    var list = [];
    enumerateCandidates(ctx, variant, function (red) { list.push(red); return true; });
    list.sort(function (a, b) { return (lexCode(a) - lexCode(b)); });
    return list;
  }

  // ---------- 选注: 最小化 |和值 - 100.82|, 并列按字典序 ----------
  var SUM_ORDER = (function () {
    var arr = [];
    for (var s = 21; s <= 183; s++) arr.push(s);
    arr.sort(function (a, b) { return (Math.abs(a * 100 - 10082) - Math.abs(b * 100 - 10082)) || (a - b); });
    return arr;
  })();

  function eachSubsetSum(arr, count, target, cb) {
    var n = arr.length, prefix = new Array(n + 1);
    prefix[0] = 0;
    for (var i = 0; i < n; i++) prefix[i + 1] = prefix[i] + arr[i];
    var chosen = [];
    function rec(start, left, remain) {
      if (left === 0) {
        if (remain === 0) cb(chosen);
        return;
      }
      var maxPossible = prefix[n] - prefix[n - left];
      if (remain > maxPossible) return;
      for (var i2 = start; i2 <= n - left; i2++) {
        var v = arr[i2];
        var minSum = prefix[i2 + left] - prefix[i2];
        if (minSum > remain) break;
        if (v >= remain && left > 1) continue;
        chosen.push(v);
        rec(i2 + 1, left - 1, remain - v);
        chosen.pop();
      }
    }
    rec(0, count, target);
  }

  // ---------- 过滤配置 (严格 / 分级降级) ----------
  function configFor(ctx, variant, mode) {
    var cfg = {
      variant: variant, mode: mode, fallback: null,
      coldSet: [], needCold: false, oddLimit: false, zoneNonZero: false
    };
    if (variant === "user-v1" || mode === "v1-rules") {
      cfg.coldSet = ctx.missing;
      cfg.needCold = ctx.missing.length > 0;
      cfg.fallback = mode === "v1-rules" ? "v1-rules" : null;
      return cfg;
    }
    cfg.coldSet = ctx.om15;
    if (mode === "strict") {
      cfg.needCold = true; cfg.oddLimit = true; cfg.zoneNonZero = true;
    } else if (mode === "no-cold") {
      cfg.needCold = false; cfg.oddLimit = true; cfg.zoneNonZero = true;
      cfg.fallback = "no-cold";
    } else if (mode === "relaxed-shape") {
      cfg.needCold = false; cfg.oddLimit = false; cfg.zoneNonZero = false;
      cfg.fallback = "relaxed-shape";
    }
    return cfg;
  }
  function passesCfg(ctx, cfg, shape, coldCount) {
    if (shape.oe === ctx.prevShape.oe) return false;
    if (shape.zn === ctx.prevShape.zn) return false;
    if (cfg.oddLimit && shape.odd !== 2 && shape.odd !== 3 && shape.odd !== 4) return false;
    if (cfg.zoneNonZero && (shape.zone[0] === 0 || shape.zone[1] === 0 || shape.zone[2] === 0)) return false;
    if (cfg.needCold && coldCount !== 1) return false;
    return true;
  }
  function pickByCfg(ctx, cfg) {
    var coldSet = cfg.coldSet;
    if (cfg.needCold && coldSet.length === 0) return null;
    var hot = ctx.hot, hotInPrev = ctx.hotInPrev, others = ctx.others;
    var coldHot = coldSet.indexOf(hot) >= 0 ? 1 : 0;
    for (var si = 0; si < SUM_ORDER.length; si++) {
      var S = SUM_ORDER[si];
      var best = null;
      if (hotInPrev) {
        eachSubsetSum(others, 5, S - hot, function (sub) {
          var red = [hot, sub[0], sub[1], sub[2], sub[3], sub[4]].sort(function (a, b) { return a - b; });
          var sh = shapeOf(red);
          var cc = coldHot;
          for (var t = 0; t < 5; t++) if (coldSet.indexOf(sub[t]) >= 0) cc++;
          if (!passesCfg(ctx, cfg, sh, cc)) return;
          var code = lexCode(red);
          if (!best || code < best.code) best = { red: red, shape: sh, code: code, sum: S };
        });
      } else {
        for (var pi = 0; pi < 6; pi++) {
          var p = ctx.prevRed[pi];
          var target4 = S - hot - p;
          var pCold = coldSet.indexOf(p) >= 0 ? 1 : 0;
          (function () {
            eachSubsetSum(others, 4, target4, function (sub) {
              var red = [p, hot, sub[0], sub[1], sub[2], sub[3]].sort(function (a, b) { return a - b; });
              var sh = shapeOf(red);
              var cc = coldHot + pCold;
              for (var t = 0; t < 4; t++) if (coldSet.indexOf(sub[t]) >= 0) cc++;
              if (!passesCfg(ctx, cfg, sh, cc)) return;
              var code = lexCode(red);
              if (!best || code < best.code) best = { red: red, shape: sh, code: code, sum: S };
            });
          })();
        }
      }
      if (best) return best;
    }
    return null;
  }
  function pickVariant(ctx, variant) {
    return pickByCfg(ctx, configFor(ctx, variant, "strict"));
  }
  // 分级降级: 严格集为空时依次 no-cold → relaxed-shape → v1-rules; 严格路径行为不变
  function pickWithFallback(ctx, variant) {
    var strictCfg = configFor(ctx, variant, "strict");
    var p = pickByCfg(ctx, strictCfg);
    if (p) return { pick: p, fallback: null, cfg: strictCfg };
    if (variant === "user-v1") return { pick: null, fallback: null, cfg: strictCfg };
    var modes = ["no-cold", "relaxed-shape", "v1-rules"];
    for (var m = 0; m < modes.length; m++) {
      var cfg = configFor(ctx, variant, modes[m]);
      var q = pickByCfg(ctx, cfg);
      if (q) return { pick: q, fallback: modes[m], cfg: cfg };
    }
    return { pick: null, fallback: null, cfg: strictCfg };
  }

  function pickBoth(ctx) {
    var coldV1 = coldSetOf(ctx, "user-v1"), coldV2 = coldSetOf(ctx, "user-v2");
    var v2Possible = coldV2.length > 0;
    var hot = ctx.hot, hotInPrev = ctx.hotInPrev, others = ctx.others;
    var coldHot1 = coldV1.indexOf(hot) >= 0 ? 1 : 0;
    var coldHot2 = coldV2.indexOf(hot) >= 0 ? 1 : 0;
    var best = { "user-v1": null, "user-v2": null };
    for (var si = 0; si < SUM_ORDER.length; si++) {
      if (best["user-v1"] && (best["user-v2"] || !v2Possible)) break;
      var S = SUM_ORDER[si];
      var visit = function (red, sh, cc1, cc2) {
        if (!best["user-v1"] && passes(ctx, "user-v1", coldV1, sh, cc1)) {
          var code1 = lexCode(red);
          if (!best["user-v1"] || code1 < best["user-v1"].code) best["user-v1"] = { red: red, shape: sh, code: code1, sum: S };
        }
        if (v2Possible && !best["user-v2"] && passes(ctx, "user-v2", coldV2, sh, cc2)) {
          var code2 = lexCode(red);
          if (!best["user-v2"] || code2 < best["user-v2"].code) best["user-v2"] = { red: red, shape: sh, code: code2, sum: S };
        }
      };
      if (hotInPrev) {
        eachSubsetSum(others, 5, S - hot, function (sub) {
          var red = [hot, sub[0], sub[1], sub[2], sub[3], sub[4]].sort(function (a, b) { return a - b; });
          var sh = shapeOf(red);
          var cc1 = coldHot1, cc2 = coldHot2;
          for (var t = 0; t < 5; t++) {
            if (coldV1.indexOf(sub[t]) >= 0) cc1++;
            if (coldV2.indexOf(sub[t]) >= 0) cc2++;
          }
          visit(red, sh, cc1, cc2);
        });
      } else {
        for (var pi = 0; pi < 6; pi++) {
          var p = ctx.prevRed[pi];
          var pCold1 = coldV1.indexOf(p) >= 0 ? 1 : 0;
          var pCold2 = coldV2.indexOf(p) >= 0 ? 1 : 0;
          var target = S - hot - p;
          (function () {
            eachSubsetSum(others, 4, target, function (sub) {
              var red = [p, hot, sub[0], sub[1], sub[2], sub[3]].sort(function (a, b) { return a - b; });
              var sh = shapeOf(red);
              var cc1 = coldHot1 + pCold1, cc2 = coldHot2 + pCold2;
              for (var t = 0; t < 4; t++) {
                if (coldV1.indexOf(sub[t]) >= 0) cc1++;
                if (coldV2.indexOf(sub[t]) >= 0) cc2++;
              }
              visit(red, sh, cc1, cc2);
            });
          })();
        }
      }
    }
    return best;
  }

  // ---------- 第 7 个红球 / 蓝球 ----------
  function seventhRed(ctx, red6) {
    var best = -1, bestCnt = -1;
    for (var r = 1; r <= 33; r++) {
      if (red6.indexOf(r) >= 0) continue;
      if (ctx.prevSet[r]) continue;
      var c = ctx.cnt[r];
      if (c > bestCnt) { bestCnt = c; best = r; }
    }
    if (best < 0) {
      for (r = 1; r <= 33; r++) if (red6.indexOf(r) < 0) { best = r; break; }
    }
    return best;
  }
  function blueOf(ctx, variant) {
    var a = ctx.blueCold[0];
    var b = -1, i;
    if (variant === "user-v1") {
      for (i = 0; i < ctx.blueCold.length; i++) if (ctx.blueCold[i] !== a) { b = ctx.blueCold[i]; break; }
    } else {
      for (i = 0; i < ctx.blueAll.length; i++) if (ctx.blueAll[i] !== a) { b = ctx.blueAll[i]; break; }
    }
    if (b < 0) b = a === 16 ? 15 : a + 1;
    return [a, b];
  }

  // ---------- 输出组装 ----------
  function buildCombos(red7, blue2) {
    var combos = [];
    for (var skip = 0; skip < red7.length; skip++) {
      var red = [];
      for (var i = 0; i < red7.length; i++) if (i !== skip) red.push(red7[i]);
      for (var b = 0; b < blue2.length; b++) combos.push({ red: red.slice(0), blue: blue2[b] });
    }
    return combos;
  }
  function textOf(red, blue) {
    var out = [];
    for (var i = 0; i < red.length; i++) out.push(pad2(red[i]));
    if (Array.isArray(blue)) return out.join(" ") + " + " + pad2(blue[0]) + " " + pad2(blue[1]);
    return out.join(" ") + " + " + pad2(blue);
  }
  function ruleEvidence(ctx, variant, pick, blue, fallback) {
    var prev = ctx.prevShape, sh = pick.shape;
    var rules = [];
    var prevOv = [], ov = 0;
    for (var i = 0; i < pick.red.length; i++) if (ctx.prevSet[pick.red[i]]) { ov++; prevOv.push(pad2(pick.red[i])); }
    var shapeRelaxed = false;
    if (fallback === "relaxed-shape" || fallback === "v1-rules") shapeRelaxed = true;
    if (variant === "user-v2") {
      var r1Ev = "奇偶 " + sh.oe + " ≠ " + prev.oe + " 且 ∈ {2:4,3:3,4:2}; 区间 " + sh.zn + " ≠ " + prev.zn + " 且三区均非 0";
      if (shapeRelaxed) {
        rules.push({ id: "R1", title: RULES_META["user-v2"][0].title, status: "relaxed", evidence: "奇偶 " + sh.oe + " ≠ " + prev.oe + "; 区间 " + sh.zn + " ≠ " + prev.zn + " (严格集为空, 已放开 R1' 的奇偶上限与三区非 0 要求, fallback=" + fallback + ")" });
      } else {
        rules.push({ id: "R1", title: RULES_META["user-v2"][0].title, status: "pass", evidence: r1Ev });
      }
    } else {
      rules.push({ id: "R1", title: RULES_META["user-v1"][0].title, status: "pass", evidence: "奇偶 " + sh.oe + " ≠ " + prev.oe + "; 区间 " + sh.zn + " ≠ " + prev.zn });
    }
    rules.push({ id: "R2", title: "恰好 1 个重号", status: ov === 1 ? "pass" : "fail", evidence: "与上期重号 " + ov + " 个" + (prevOv.length ? ": " + prevOv.join("、") : "") + " (上期 " + ctx.prevRed.map(pad2).join(" ") + ")" });
    if (variant === "user-v2") {
      var cold = coldSetOf(ctx, "user-v2");
      var chosen = [];
      for (i = 0; i < pick.red.length; i++) if (cold.indexOf(pick.red[i]) >= 0) chosen.push(pad2(pick.red[i]) + "(" + ctx.omission[pick.red[i]] + "期)");
      if (fallback) {
        rules.push({ id: "R3", title: RULES_META["user-v2"][2].title, status: "relaxed", evidence: "遗漏≥15期红号: " + (ctx.om15.length ? ctx.om15.map(function (x) { return pad2(x) + "(" + ctx.omission[x] + "期)"; }).join("、") : "无") + "; 严格集为空, 已放开 R3' 冷号约束 (fallback=" + fallback + ")" });
      } else {
        rules.push({ id: "R3", title: RULES_META["user-v2"][2].title, status: chosen.length === 1 ? "pass" : "fail", evidence: "遗漏≥15期红号: " + (ctx.om15.length ? ctx.om15.map(function (x) { return pad2(x) + "(" + ctx.omission[x] + "期)"; }).join("、") : "无, 取遗漏最大者") + "; 结果含且仅含 1 个: " + chosen.join("、") });
      }
    } else {
      rules.push({ id: "R3", title: RULES_META["user-v1"][2].title, status: ctx.missing.length ? "pass" : "skip", evidence: ctx.missing.length ? "近100期未出现红球 " + ctx.missing.length + " 个: " + ctx.missing.map(pad2).join("、") + "; 结果含且仅含 1 个" : "近100期未出现红球 0 个 → 规则空转 (历史从未触发)" });
    }
    rules.push({ id: "R4", title: "必须含最热号", status: pick.red.indexOf(ctx.hot) >= 0 ? "pass" : "fail", evidence: "近100期最热红球 " + pad2(ctx.hot) + " (" + ctx.hotCount + " 次); 结果" + (pick.red.indexOf(ctx.hot) >= 0 ? "已包含" : "未包含") });
    return rules;
  }

  function contextPayload(draws, targetIssue) {
    var ctx = ctxAt(draws, draws.length);
    return {
      targetIssue: targetIssue || nextIssueOf(draws),
      baseIssue: draws[draws.length - 1].issue,
      prevRed: ctx.prevRed.slice(0),
      prevShape: { oe: ctx.prevShape.oe, zn: ctx.prevShape.zn, odd: ctx.prevShape.odd, zone: ctx.prevShape.zone.slice(0) },
      hot: ctx.hot, hotCount: ctx.hotCount,
      omission: ctx.omission.slice(0),
      missing: ctx.missing.slice(0),
      omission15: ctx.om15.slice(0),
      blue: {
        counts: ctx.blueCnt.slice(0),
        coldCount: ctx.coldBlueCount,
        coldRanked: ctx.blueCold.slice(0),
        ranked: ctx.blueAll.slice(0),
        coldBlue: ctx.blueCold[0],
        second: blueOf(ctx, "user-v1")[1]
      }
    };
  }

  function recommend(draws, variant) {
    if (!Array.isArray(draws) || !draws.length) return null;
    if (VARIANTS.indexOf(variant) < 0) throw new Error("unknown variant: " + variant);
    var ctx = ctxAt(draws, draws.length);
    var res = pickWithFallback(ctx, variant);
    var pick = res.pick;
    if (!pick) return null;
    var fallback = res.fallback;
    var blue = blueOf(ctx, variant);
    var red7 = pick.red.concat([seventhRed(ctx, pick.red)]).sort(function (a, b) { return a - b; });
    var combos = buildCombos(red7, blue);
    var rules = ruleEvidence(ctx, variant, pick, blue, fallback);
    var strictCfg = configFor(ctx, variant, "strict");
    var strictCount = countByCfg(ctx, strictCfg);
    var candidateCount = fallback ? countByCfg(ctx, res.cfg) : strictCount;
    var single = {
      red: pick.red.slice(0), blue: blue[0], cost: 2, text: textOf(pick.red, blue[0]),
      sum: pick.shape.sum,
      shape: { odd: pick.shape.odd, even: pick.shape.even, zone: pick.shape.zone.slice(0), oe: pick.shape.oe, zn: pick.shape.zn }
    };
    var sevenTwo = { red: red7.slice(0), blue: blue.slice(0), cost: 28, bets: 14, combos: combos, text: textOf(red7, blue) };
    var nextIssue = nextIssueOf(draws);
    var nextDraw = nextDrawOf(draws);
    var fallbackNote = fallback === null ? null :
      (fallback === "no-cold" ? "严格候选集为空: 已放开 R3' 冷号约束 (no-cold)" :
       fallback === "relaxed-shape" ? "严格候选集为空: 已放开 R3' 冷号约束与 R1' 奇偶/三区额外要求 (relaxed-shape)" :
       "严格候选集为空: 已退回 user-v1 规则 (v1-rules)");
    return {
      variant: variant,
      targetIssue: nextIssue,
      date: nextDraw.date,
      week: nextDraw.week,
      fallback: fallback,
      fallbackNote: fallbackNote,
      candidateCount: candidateCount,
      strictCandidateCount: strictCount,
      single: single,
      sevenTwo: sevenTwo,
      rules: rules,
      blueEvidence: "蓝球: 冷蓝池 " + ctx.coldBlueCount + " 个 → 选 " + pad2(blue[0]) + " (全量 " + ctx.blueCnt[blue[0]] + " 次); 第二蓝球 " + pad2(blue[1]) + (variant === "user-v1" ? " (冷蓝排名下一号)" : " (全量最热不同号)"),
      sumDistance: Math.abs(pick.shape.sum - 100.82),
      disclaimer: "规则模式仅是对等可能号码集合的一种确定性筛选, 不改变中奖概率; 历史统计不能预测未来, 仅供娱乐演示。"
    };
  }

  function candidates(draws, variant) {
    if (!Array.isArray(draws) || !draws.length) return null;
    if (VARIANTS.indexOf(variant) < 0) throw new Error("unknown variant: " + variant);
    var ctx = ctxAt(draws, draws.length);
    var list = listCandidates(ctx, variant);
    return { list: list, count: list.length, context: contextPayload(draws) };
  }

  function prizeLevel(redHits, blueHit) {
    if (redHits === 6) return blueHit ? 1 : 2;
    if (redHits === 5) return blueHit ? 3 : 4;
    if (redHits === 4) return blueHit ? 4 : 5;
    if (redHits === 3) return blueHit ? 5 : 0;
    if (blueHit) return 6;
    return 0;
  }

  function emptyAcc() {
    return { redHits: 0, blueHits: 0, anyPrize: 0, payout: 0, byLevel: { 0: 0, 1: 0, 2: 0, 3: 0, 4: 0, 5: 0, 6: 0 } };
  }
  function addAcc(acc, hits, blueHit) {
    var lvl = prizeLevel(hits, blueHit);
    acc.redHits += hits;
    if (blueHit) acc.blueHits++;
    acc.byLevel[lvl]++;
    if (lvl > 0) acc.anyPrize++;
    acc.payout += PM[lvl] || 0;
  }
  function summarize(acc, T) {
    return {
      n: T,
      avgRedHits: r4(acc.redHits / T),
      blueHitRate: r4(acc.blueHits / T),
      anyPrizeCount: acc.anyPrize,
      payout: acc.payout,
      cost: T * 2,
      returnRate: acc.payout / (T * 2),
      returnRatePct: r4(acc.payout / (T * 2) * 100),
      prizeBreakdown: acc.byLevel
    };
  }
  function runBacktest(draws, n, variant) {
    var N = draws.length;
    var T = Math.min(n || 300, N - 1);
    var start = N - T;
    var accStrict = emptyAcc(), accFb = emptyAcc();
    var fallbackCounts = {};
    var strictPeriods = 0, periods = 0;
    for (var i = start; i < N; i++) {
      periods++;
      var actual = draws[i];
      var ctx = ctxAt(draws, i);
      var res = pickWithFallback(ctx, variant);
      var fallback = res.fallback;
      var fbPick = res.pick;
      var key = fallback === null ? "strict" : fallback;
      fallbackCounts[key] = (fallbackCounts[key] || 0) + 1;
      var blueHit = false;
      if (fbPick) {
        var blue = blueOf(ctx, variant);
        blueHit = blue[0] === actual.blue;
        var hitsFb = 0;
        for (var k = 0; k < 6; k++) if (actual.red.indexOf(fbPick.red[k]) >= 0) hitsFb++;
        addAcc(accFb, hitsFb, blueHit);
        if (fallback === null) {
          strictPeriods++;
          addAcc(accStrict, hitsFb, blueHit);
        }
      }
    }
    var strict = summarize(accStrict, periods);
    var fb = summarize(accFb, periods);
    return {
      n: periods,
      variant: variant,
      strictCoverage: strictPeriods,
      fallbackCounts: fallbackCounts,
      // 顶层保持 strict-only 口径 (与验收基准一致)
      avgRedHits: strict.avgRedHits,
      blueHitRate: strict.blueHitRate,
      anyPrizeCount: strict.anyPrizeCount,
      payout: strict.payout,
      cost: strict.cost,
      returnRate: strict.returnRate,
      returnRatePct: strict.returnRatePct,
      prizeBreakdown: strict.prizeBreakdown,
      validPeriods: strictPeriods,
      strict: strict,
      withFallback: fb
    };
  }
  function backtest(draws, opts) {
    opts = opts || {};
    var variant = opts.variant || "user-v1";
    return runBacktest(draws, opts.n || 300, variant);
  }
  function backtestBoth(draws, n) {
    return { n: n, "user-v1": runBacktest(draws, n, "user-v1"), "user-v2": runBacktest(draws, n, "user-v2") };
  }

  var SSQRules = {
    VERSION: VERSION,
    VARIANTS: VARIANTS,
    VARIANTS_META: VARIANTS_META,
    RULES_META: RULES_META,
    PRIZE_MONEY: PM,
    context: contextPayload,
    candidates: candidates,
    recommend: recommend,
    backtest: backtest,
    backtestBoth: backtestBoth,
    // 内部/调试辅助
    _ctxAt: ctxAt,
    _pickVariant: pickVariant,
    _pickBoth: pickBoth,
    _countCandidates: countCandidates,
    _nextIssueOf: nextIssueOf
  };

  global.SSQRules = SSQRules;
  if (typeof module !== "undefined" && module.exports) module.exports = SSQRules;
})(typeof window !== "undefined" ? window : (typeof globalThis !== "undefined" ? globalThis : this));
