/* 购彩账本: KPI + 累计盈亏曲线 + 明细表 + 分模式/分月汇总 */
(function () {
  var S = { data: null, editId: null, filterMode: "", filterRange: "" };
  var MODE = { engine: "引擎模式", "user-v1": "规则 v1", "user-v2": "规则 v2", mixed: "混合/自选", other: "其他" };
  var $ = function (id) { return document.getElementById(id); };
  var money = function (v) { return (Number(v) || 0).toFixed(2).replace(/\.00$/, ""); };
  var pnlCls = function (v) { return v > 0 ? "pnl-pos" : v < 0 ? "pnl-neg" : "muted"; };
  var esc = function (s) { return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]; }); };

  function load() {
    return fetch("/api/ledger").then(function (r) { return r.json(); }).then(function (j) {
      if (j.ok) { S.data = j; renderAll(); }
    }).catch(function () {});
  }

  function renderAll() { renderKpis(); renderChart(); renderBreakdowns(); renderTable(); }

  function renderKpis() {
    var s = S.data.summary || {};
    var cards = [
      { k: "累计投入", v: money(s.spend) + " 元", cls: "" },
      { k: "累计中奖", v: money(s.win) + " 元", cls: "" },
      { k: "累计盈亏", v: (s.pnl > 0 ? "+" : "") + money(s.pnl) + " 元", cls: pnlCls(s.pnl) },
      { k: "回报率", v: (s.roi > 0 ? "+" : "") + (Number(s.roi) || 0).toFixed(1) + "%", cls: pnlCls(s.pnl) },
      { k: "期数 / 注数", v: (s.count || 0) + " 期 / " + (s.bets || 0) + " 注", cls: "" },
      { k: "期均投入", v: money(s.avgSpend) + " 元", cls: "" },
    ];
    $("ledgerKpis").innerHTML = cards.map(function (c) {
      return '<div class="ledger-kpi"><span>' + c.k + '</span><b class="' + c.cls + '">' + c.v + "</b></div>";
    }).join("");
  }

  function renderChart() {
    var box = $("pnlChart"), note = $("pnlChartNote");
    var series = (S.data.summary || {}).series || [];
    if (!series.length) {
      box.innerHTML = '<p class="muted" style="padding:1.2rem 0">还没有记录。填一笔后这里会显示累计盈亏曲线。</p>';
      note.textContent = "";
      return;
    }
    var W = 820, H = 240, PL = 52, PR = 18, PT = 18, PB = 30;
    var cums = series.map(function (s) { return s.cum; });
    var lo = Math.min(0, Math.min.apply(null, cums)), hi = Math.max(0, Math.max.apply(null, cums));
    if (hi === lo) { hi += 10; lo -= 10; }
    var span = hi - lo;
    var x = function (i) { return series.length === 1 ? PL + (W - PL - PR) / 2 : PL + i * (W - PL - PR) / (series.length - 1); };
    var y = function (v) { return PT + (hi - v) / span * (H - PT - PB); };
    var pts = series.map(function (s, i) { return x(i) + "," + y(s.cum); }).join(" ");
    var area = "M" + x(0) + "," + y(0) + " L" + pts.split(" ").join(" L") + " L" + x(series.length - 1) + "," + y(0) + " Z";
    var zeroY = y(0);
    var grid = [0, 0.25, 0.5, 0.75, 1].map(function (t) {
      var v = lo + span * t, yy = y(v);
      return '<line x1="' + PL + '" y1="' + yy + '" x2="' + (W - PR) + '" y2="' + yy + '" stroke="rgba(120,120,120,.14)" />' +
        '<text x="' + (PL - 8) + '" y="' + (yy + 4) + '" text-anchor="end" font-size="10" fill="#8a8a8a">' + Math.round(v) + "</text>";
    }).join("");
    var dots = series.map(function (s, i) {
      return '<circle cx="' + x(i) + '" cy="' + y(s.cum) + '" r="2.6" fill="' + (s.cum >= 0 ? "#1f9d55" : "#d64545") + '"><title>第' + esc(s.issue) + " 期 累计 " + s.cum + " 元</title></circle>";
    }).join("");
    var last = series[series.length - 1];
    box.innerHTML = '<svg viewBox="0 0 ' + W + " " + H + '" class="pnl-svg" role="img" aria-label="累计盈亏走势">' +
      grid +
      '<line x1="' + PL + '" y1="' + zeroY + '" x2="' + (W - PR) + '" y2="' + zeroY + '" stroke="rgba(120,120,120,.45)" stroke-dasharray="4 4" />' +
      '<path d="' + area + '" fill="rgba(214,69,69,.10)" stroke="none" />' +
      '<polyline points="' + pts + '" fill="none" stroke="#d64545" stroke-width="2" />' +
      dots +
      '<text x="' + PL + '" y="' + (H - 8) + '" font-size="10" fill="#8a8a8a">第 ' + esc(series[0].issue) + " 期</text>" +
      '<text x="' + (W - PR) + '" y="' + (H - 8) + '" text-anchor="end" font-size="10" fill="#8a8a8a">第 ' + esc(last.issue) + " 期</text>" +
      '<text x="' + x(series.length - 1) + '" y="' + (y(last.cum) - 10) + '" text-anchor="end" font-size="11" font-weight="600" fill="' + (last.cum >= 0 ? "#1f9d55" : "#d64545") + '">' + (last.cum > 0 ? "+" : "") + last.cum + " 元</text>" +
      "</svg>";
    note.textContent = series.length + " 期 · 当前累计 " + (last.cum > 0 ? "+" : "") + last.cum + " 元";
  }

  function renderBreakdowns() {
    var s = S.data.summary || {};
    var byMode = s.byMode || {}, byMonth = s.byMonth || {};
    var mrows = Object.keys(byMode).map(function (k) {
      var m = byMode[k], p = (m.win || 0) - (m.spend || 0);
      return "<tr><td>" + esc(MODE[k] || k) + '</td><td class="num">' + (m.count || 0) + '</td><td class="num">' + (m.bets || 0) + '</td><td class="num">' + money(m.spend) + '</td><td class="num">' + money(m.win) + '</td><td class="num ' + pnlCls(p) + '">' + (p > 0 ? "+" : "") + money(p) + "</td></tr>";
    }).join("") || '<tr><td colspan="6" class="muted">暂无</td></tr>';
    var months = Object.keys(byMonth).filter(function (k) { return k !== "未定日期"; }).sort().reverse();
    if (byMonth["未定日期"]) months.push("未定日期");
    var mrows2 = months.map(function (k) {
      var m = byMonth[k], p = (m.win || 0) - (m.spend || 0);
      return "<tr><td>" + esc(k) + '</td><td class="num">' + (m.count || 0) + '</td><td class="num">' + money(m.spend) + '</td><td class="num">' + money(m.win) + '</td><td class="num ' + pnlCls(p) + '">' + (p > 0 ? "+" : "") + money(p) + "</td></tr>";
    }).join("") || '<tr><td colspan="5" class="muted">暂无</td></tr>';
    $("ledgerBreakdowns").innerHTML =
      '<h4 class="ledger-sub">分模式</h4><div class="table-scroll"><table class="ledger-table"><thead><tr><th>模式</th><th class="num">期数</th><th class="num">注数</th><th class="num">投入</th><th class="num">中奖</th><th class="num">盈亏</th></tr></thead><tbody>' + mrows + "</tbody></table></div>" +
      '<h4 class="ledger-sub">分月</h4><div class="table-scroll"><table class="ledger-table"><thead><tr><th>月份</th><th class="num">期数</th><th class="num">投入</th><th class="num">中奖</th><th class="num">盈亏</th></tr></thead><tbody>' + mrows2 + "</tbody></table></div>";
  }

  function filtered() {
    var list = ((S.data && S.data.entries) || []).slice().sort(function (a, b) { return String(a.issue).localeCompare(String(b.issue)); });
    if (S.filterMode) list = list.filter(function (e) { return (e.mode || "engine") === S.filterMode; });
    if (S.filterRange) list = list.slice(-Number(S.filterRange));
    return list;
  }

  function renderTable() {
    var cumMap = {};
    ((S.data.summary || {}).series || []).forEach(function (s) { cumMap[s.issue + "|" + s.mode] = s.cum; });
    var list = filtered().reverse();
    if (!list.length) { $("ledgerBody").innerHTML = '<tr><td colspan="11" class="muted">还没有记录。左侧填一笔试试。</td></tr>'; return; }
    $("ledgerBody").innerHTML = list.map(function (e) {
      var p = (Number(e.win) || 0) - (Number(e.amount) || 0);
      var roi = Number(e.amount) > 0 ? p / Number(e.amount) * 100 : 0;
      var cum = cumMap[e.issue + "|" + (e.mode || "engine")];
      return "<tr>" +
        '<td class="mono">' + esc(e.issue) + "</td>" +
        "<td>" + esc(e.date || "—") + "</td>" +
        "<td>" + esc(MODE[e.mode] || e.mode) + "</td>" +
        '<td class="num">' + (e.bets || 0) + "</td>" +
        '<td class="num">' + money(e.amount) + "</td>" +
        '<td class="num">' + money(e.win) + "</td>" +
        '<td class="num ' + pnlCls(p) + '">' + (p > 0 ? "+" : "") + money(p) + "</td>" +
        '<td class="num ' + pnlCls(cum) + '">' + (cum == null ? "—" : (cum > 0 ? "+" : "") + money(cum)) + "</td>" +
        '<td class="num ' + pnlCls(p) + '">' + (roi > 0 ? "+" : "") + roi.toFixed(1) + "%</td>" +
        "<td>" + esc(e.note || "") + "</td>" +
        '<td class="nowrap"><button type="button" class="btn btn-sm" data-edit="' + esc(e.id) + '">编辑</button> <button type="button" class="btn btn-sm" data-del="' + esc(e.id) + '">删除</button></td>' +
        "</tr>";
    }).join("");
  }

  function fillForm(e) {
    S.editId = e.id;
    $("ledIssue").value = e.issue || "";
    $("ledDate").value = e.date || "";
    $("ledMode").value = e.mode || "engine";
    $("ledBets").value = e.bets || "";
    $("ledAmount").value = e.amount || "";
    $("ledWin").value = e.win || "";
    $("ledNote").value = e.note || "";
    $("ledgerFormTitle").textContent = "编辑第 " + e.issue + " 期";
    window.scrollTo({ top: $("ledger").offsetTop - 70, behavior: "smooth" });
  }

  function resetForm() {
    S.editId = null;
    ["ledIssue", "ledDate", "ledBets", "ledAmount", "ledWin", "ledNote"].forEach(function (id) { $(id).value = ""; });
    $("ledMode").value = "engine";
    $("ledgerFormTitle").textContent = "记一笔";
  }

  function autoFill() {
    var issue = ($("ledIssue").value || "").trim(), mode = $("ledMode").value;
    var sug = (S.data && S.data.suggest) || {};
    var s = sug[issue];
    if (!s) { $("ledgerTip").textContent = "该期暂无推荐归档（或尚未开奖），无法自动结算，可手动填中奖金额。"; return; }
    var m = s.modes[mode];
    if (!m) { $("ledgerTip").textContent = "该期没有“" + (MODE[mode] || mode) + "”模式归档，换一个模式或手动填。"; return; }
    var total = (m.single.payout || 0) + (m.sevenTwo.payout || 0);
    $("ledWin").value = money(total);
    $("ledgerTip").textContent = "自动结算：" + (m.single.level ? "单式中" + m.single.level + "等奖 " + m.single.payout + " 元" : "单式未中") +
      "；7+2 " + m.sevenTwo.payout + " 元（成本 28 元）";
  }

  function submit(e) {
    e.preventDefault();
    var payload = {
      id: S.editId || undefined,
      issue: ($("ledIssue").value || "").trim(),
      date: $("ledDate").value,
      mode: $("ledMode").value,
      bets: Number($("ledBets").value || 0),
      amount: Number($("ledAmount").value || 0),
      win: Number($("ledWin").value || 0),
      note: ($("ledNote").value || "").trim(),
    };
    fetch("/api/ledger", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) })
      .then(function (r) { return r.json(); })
      .then(function (j) {
        if (!j.ok) { alert(j.message || "保存失败"); return; }
        S.data = { ok: true, entries: j.entries, summary: j.summary, suggest: S.data.suggest || {} };
        resetForm(); renderAll();
      });
  }

  function init() {
    var form = $("ledgerForm");
    if (!form) return;
    form.addEventListener("submit", submit);
    $("ledAuto").addEventListener("click", autoFill);
    $("ledReset").addEventListener("click", resetForm);
    $("ledFilterMode").addEventListener("change", function (e) { S.filterMode = e.target.value; renderTable(); });
    $("ledFilterRange").addEventListener("change", function (e) { S.filterRange = e.target.value; renderTable(); });
    $("ledgerBody").addEventListener("click", function (e) {
      var ed = e.target.closest("[data-edit]"), dl = e.target.closest("[data-del]");
      if (ed) {
        var id = ed.getAttribute("data-edit");
        var row = (S.data.entries || []).filter(function (x) { return x.id === id; })[0];
        if (row) fillForm(row);
      } else if (dl) {
        if (!confirm("删除这条记录？")) return;
        fetch("/api/ledger", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "delete", id: dl.getAttribute("data-del") }) })
          .then(function (r) { return r.json(); }).then(function (j) { if (j.ok) { S.data = { ok: true, entries: j.entries, summary: j.summary, suggest: S.data.suggest || {} }; renderAll(); } });
      }
    });
    document.addEventListener("ssq:ledger-changed", function () { load(); });
    load();
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();
})();
