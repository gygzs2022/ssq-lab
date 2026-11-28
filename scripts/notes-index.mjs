// 由 data/periods/*.ai.md 重建 data/ai-notes.js (window.__AI_NOTES__)
import fs from "node:fs";
import path from "node:path";

export function buildNotesIndex(DATA) {
  const dir = path.join(DATA, "periods");
  const notes = [];
  try {
    for (const f of fs.readdirSync(dir)) {
      if (!/^\d{7}\.ai\.md$/.test(f)) continue;
      const md = fs.readFileSync(path.join(dir, f), "utf8");
      const body = md
        .replace(/^#[^\n]*\n+/, "")
        .replace(/^生成:[^\n]*\n+/m, "")
        .trim();
      notes.push({ issue: f.slice(0, 7), text: body, source: /（大模型版）/.test(md) ? "llm" : "rule" });
    }
  } catch {}
  notes.sort((a, b) => b.issue.localeCompare(a.issue));
  const payload = { generatedAt: new Date().toISOString(), items: notes.slice(0, 40) };
  fs.writeFileSync(path.join(DATA, "ai-notes.js"), "window.__AI_NOTES__ = " + JSON.stringify(payload) + ";\n", "utf8");
  return payload;
}
