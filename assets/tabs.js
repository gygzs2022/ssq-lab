/* 分页(Tab)导航: 把长页面拆成 7 个板块, 支持深链(#id)与记忆上次所在页 */
(function () {
  var TABS = [
    { id: "overview", label: "总览", icon: "首页", sections: ["latest", "recommend"] },
    { id: "mode", label: "推荐研究", icon: "模式", sections: ["rulesmode", "hittrack", "external"] },
    { id: "chat", label: "对话", icon: "对话", sections: ["chat"] },
    { id: "ledger", label: "管账", icon: "账本", sections: ["ledger"] },
    { id: "data", label: "开奖数据", icon: "数据", sections: ["draws", "charts"] },
    { id: "prob", label: "概率分析", icon: "概率", sections: ["probability"] },
    { id: "jilin", label: "吉林专区", icon: "吉林", sections: ["jilin"] },
    { id: "notes", label: "分析归档", icon: "分析", sections: ["ainotes", "archive"] },
  ];
  var ALL = [].concat.apply([], TABS.map(function (t) { return t.sections; }));
  var bar, current = null;

  function sectionEl(id) { return document.getElementById(id); }

  function setTab(id, opts) {
    opts = opts || {};
    var tab = TABS.filter(function (t) { return t.id === id; })[0] || TABS[0];
    if (current === tab.id && !opts.force) {
      if (opts.scrollTo) scrollToSection(opts.scrollTo);
      return;
    }
    current = tab.id;
    ALL.forEach(function (sid) {
      var el = sectionEl(sid);
      if (!el) return;
      el.hidden = tab.sections.indexOf(sid) < 0;
      el.style.display = tab.sections.indexOf(sid) < 0 ? "none" : "";
    });
    Array.prototype.forEach.call(bar.querySelectorAll("[data-tab]"), function (b) {
      var on = b.getAttribute("data-tab") === tab.id;
      b.classList.toggle("is-active", on);
      b.setAttribute("aria-selected", on ? "true" : "false");
      b.tabIndex = on ? 0 : -1;
    });
    try { localStorage.setItem("ssq-tab", tab.id); } catch (e) {}
    try { if (history.replaceState && location.protocol.startsWith("http")) history.replaceState(null, "", "#" + tab.id); } catch (e) {}
    // 让图表/懒渲染有机会重算尺寸
    window.dispatchEvent(new Event("resize"));
    document.dispatchEvent(new CustomEvent("ssq:tabshown", { detail: { tab: tab.id } }));
    if (opts.scrollTo) scrollToSection(opts.scrollTo);
    else window.scrollTo({ top: 0, behavior: "auto" });
  }

  function scrollToSection(sid) {
    var el = sectionEl(sid);
    if (!el) return;
    var top = el.getBoundingClientRect().top + window.pageYOffset - 70;
    window.scrollTo({ top: Math.max(0, top), behavior: "smooth" });
  }

  function tabOfSection(sid) {
    for (var i = 0; i < TABS.length; i++) if (TABS[i].sections.indexOf(sid) >= 0) return TABS[i].id;
    return null;
  }

  function fromHash() {
    var h = (location.hash || "").replace("#", "");
    if (!h) return null;
    if (TABS.some(function (t) { return t.id === h; })) return { tab: h };
    var t = tabOfSection(h);
    return t ? { tab: t, section: h } : null;
  }

  function init() {
    bar = document.getElementById("tabBar");
    if (!bar) return;
    bar.innerHTML = TABS.map(function (t) {
      return '<button type="button" class="tab-btn" role="tab" data-tab="' + t.id + '" aria-selected="false" tabindex="-1">' +
        '<span class="tab-name">' + t.label + "</span></button>";
    }).join("");

    bar.addEventListener("click", function (e) {
      var b = e.target.closest("[data-tab]");
      if (!b) return;
      setTab(b.getAttribute("data-tab"), { force: true });
    });
    bar.addEventListener("keydown", function (e) {
      var idx = TABS.findIndex(function (t) { return t.id === current; });
      if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
        e.preventDefault();
        var next = (idx + (e.key === "ArrowRight" ? 1 : TABS.length - 1)) % TABS.length;
        setTab(TABS[next].id, { force: true });
        bar.querySelector('[data-tab="' + TABS[next].id + '"]').focus();
      }
    });

    // 页面内任意 #锚点 点击: 先切 tab 再滚动
    document.addEventListener("click", function (e) {
      var a = e.target.closest('a[href^="#"]');
      if (!a) return;
      var h = a.getAttribute("href").slice(1);
      if (!h || h === "main") return;
      var t = tabOfSection(h);
      if (!t) return;
      e.preventDefault();
      setTab(t, { force: true, scrollTo: h === "latest" ? null : h });
    });

    var start = fromHash();
    if (!start) {
      var saved = null;
      try { saved = localStorage.getItem("ssq-tab"); } catch (err) {}
      start = { tab: saved && TABS.some(function (t) { return t.id === saved; }) ? saved : "overview" };
    }
    setTab(start.tab, { force: true, scrollTo: start.section || null });

    window.addEventListener("hashchange", function () {
      var x = fromHash();
      if (x) setTab(x.tab, { force: true, scrollTo: x.section || null });
    });
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();
})();
