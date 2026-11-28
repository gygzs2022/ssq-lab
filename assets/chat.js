/* 站内对话 (账本已独立到 ledger.js) */
(function () {
  var logEl, formEl, textEl, sendEl, hintEl, quickEl, history = [];

  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }
  function addMsg(role, text, ts) {
    var d = document.createElement("div");
    d.className = "chat-msg chat-msg--" + (role === "assistant" ? "ai" : "me");
    d.innerHTML = '<div class="chat-bubble">' + esc(text).replace(/\n/g, "<br>") + "</div>" +
      (ts ? '<div class="chat-time">' + esc(new Date(ts).toLocaleString("zh-CN", { hour12: false })) + "</div>" : "");
    logEl.appendChild(d);
    logEl.scrollTop = logEl.scrollHeight;
    return d;
  }
  function load() {
    fetch("/api/chat/history").then(function (r) { return r.json(); }).then(function (j) {
      logEl.innerHTML = "";
      history = (j.messages || []).slice(-20);
      if (!history.length) {
        addMsg("assistant", "你好，我是站内助手。可以问我：下期号码、本期形态、回测表现。\n记账直接说：“131期买了2注单式共4元，没中”，会自动写进「管账」页。", null);
      } else {
        history.forEach(function (m) { addMsg(m.role, m.content, m.ts); });
      }
      hintEl.textContent = j.llm
        ? "模型：" + (j.model || "未知") + " · 由 NAS 调用"
        : "⚠ 服务端未配置 LLM Key，对话不可用。";
    }).catch(function () {
      logEl.innerHTML = '<p class="muted">对话服务不可用（请通过 NAS 地址访问）。</p>';
    });
  }
  function send(text) {
    if (!text) return;
    addMsg("user", text, new Date().toISOString());
    history.push({ role: "user", content: text });
    var pending = addMsg("assistant", "……", null);
    sendEl.disabled = true;
    fetch("/api/chat", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ message: text, history: history.slice(-10) }) })
      .then(function (r) { return r.json(); })
      .then(function (j) {
        pending.remove();
        if (!j.ok) { addMsg("assistant", "出错了：" + (j.message || "未知错误"), null); return; }
        addMsg("assistant", j.reply, new Date().toISOString());
        history.push({ role: "assistant", content: j.reply });
        if (j.recorded) document.dispatchEvent(new CustomEvent("ssq:ledger-changed"));
      })
      .catch(function (e) { pending.remove(); addMsg("assistant", "网络错误：" + e.message, null); })
      .then(function () { sendEl.disabled = false; });
  }
  function init() {
    logEl = document.getElementById("chatLog");
    if (!logEl) return;
    formEl = document.getElementById("chatForm");
    textEl = document.getElementById("chatText");
    sendEl = document.getElementById("chatSend");
    hintEl = document.getElementById("chatHint");
    quickEl = document.getElementById("chatQuick");
    load();
    formEl.addEventListener("submit", function (e) {
      e.preventDefault();
      var t = textEl.value.trim();
      if (!t) return;
      textEl.value = "";
      send(t);
    });
    textEl.addEventListener("keydown", function (e) {
      if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) { e.preventDefault(); formEl.requestSubmit(); }
    });
    quickEl.addEventListener("click", function (e) {
      var b = e.target.closest("button[data-q]");
      if (b) send(b.getAttribute("data-q"));
    });
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();
})();
