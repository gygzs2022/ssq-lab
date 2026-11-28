/* 自动分析板块渲染 (读取 data/ai-notes.js 的 window.__AI_NOTES__) */
(function () {
  var KIND = {
    "上期回顾": "review",
    "形态观察": "insight",
    "号码解读": "insight",
    "下期号码": "next",
    "下期参考": "next",
    "规则校验": "rules",
    "回测口径": "backtest",
    "风险提示": "risk",
  };
  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }
  function fmtTime(v) {
    try { return new Date(v).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false }); } catch (e) { return v || ""; }
  }
  function render() {
    var box = document.getElementById("aiNotesList");
    if (!box) return;
    var data = window.__AI_NOTES__;
    if (!data || !Array.isArray(data.items) || !data.items.length) {
      box.innerHTML = '<article class="card ai-note-card ai-note-empty"><p class="muted">暂无自动分析（每期开奖后生成）。</p></article>';
      return;
    }
    var html = [];
    for (var i = 0; i < Math.min(data.items.length, 8); i++) {
      var it = data.items[i];
      var lines = String(it.text || "").split(/\n+/).filter(function (s) { return s.trim(); });
      var rows = lines.map(function (ln) {
        var m = ln.match(/^【([^】]+)】\s*([\s\S]*)$/);
        if (m) {
          var kind = KIND[m[1]] || "default";
          return '<div class="ai-note-row">' +
            '<span class="ai-note-tag" data-kind="' + kind + '">' + esc(m[1]) + "</span>" +
            '<p class="ai-note-text">' + esc(m[2]) + "</p></div>";
        }
        if (/^模型[:：]/.test(ln)) return '<div class="ai-note-row ai-note-row--plain"><p class="ai-note-meta">' + esc(ln) + "</p></div>";
        return '<div class="ai-note-row ai-note-row--plain"><p class="ai-note-text">' + esc(ln) + "</p></div>";
      }).join("");
      var srcLabel = it.source === "llm" ? "大模型版" : "规则版";
      html.push('<article class="card ai-note-card">');
      html.push('<header class="ai-note-head">');
      html.push('<span class="ai-note-issue">第 ' + esc(it.issue) + " 期</span>");
      html.push('<span class="ai-note-src" data-src="' + (it.source === "llm" ? "llm" : "rule") + '">' + srcLabel + "</span>");
      html.push('<button type="button" class="btn btn-sm ai-note-copy" data-issue="' + esc(it.issue) + '">复制全文</button>');
      html.push("</header>");
      html.push('<div class="ai-note-body">' + rows + "</div>");
      html.push("</article>");
    }
    html.push('<p class="muted ai-note-foot">生成时间 ' + esc(fmtTime(data.generatedAt)) + " · 共 " + data.items.length + " 期归档 · 由 NAS 自动生成</p>");
    box.innerHTML = html.join("");

    box.addEventListener("click", function (e) {
      var b = e.target.closest(".ai-note-copy");
      if (!b) return;
      var issue = b.getAttribute("data-issue");
      var item = (data.items || []).filter(function (x) { return String(x.issue) === String(issue); })[0];
      if (!item) return;
      var text = "第 " + issue + " 期自动分析\n\n" + item.text;
      var done = function () { var old = b.textContent; b.textContent = "已复制 ✓"; setTimeout(function () { b.textContent = old; }, 1500); };
      if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).then(done).catch(done);
      else { var ta = document.createElement("textarea"); ta.value = text; document.body.appendChild(ta); ta.select(); try { document.execCommand("copy"); } catch (e2) {} document.body.removeChild(ta); done(); }
    });
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", render);
  else render();
})();
