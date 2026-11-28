// 由 data/periods/*.json 重建 data/periods/index.js (window.__PERIODS__)
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DATA = path.join(ROOT, "data");
const DIR = path.join(DATA, "periods");
const pad = (n) => String(n).padStart(2, "0");
const fmt = (a) => (a || []).map(pad).join(" ");

export function rebuildPeriodsIndex() {
  const items = [];
  let files = [];
  try { files = fs.readdirSync(DIR).filter((f) => /^\d{7}\.json$/.test(f)).sort().reverse(); } catch {}
  for (const f of files) {
    let p = null;
    try { p = JSON.parse(fs.readFileSync(path.join(DIR, f), "utf8")); } catch { continue; }
    const modes = {};
    for (const k of ["engine", "user-v1", "user-v2"]) {
      const m = p.modes && p.modes[k];
      if (!m || !m.single) continue;
      modes[k] = {
        single: m.single.text || (fmt(m.single.red) + " + " + pad(m.single.blue)),
        sevenTwo: {
          red: fmt(m.sevenTwo.red),
          blue: fmt(m.sevenTwo.blue),
          cost: m.sevenTwo.cost || 28,
          bets: m.sevenTwo.bets || 14,
        },
        source: m.source || "local",
      };
      if (m.candidateCount) modes[k].candidateCount = m.candidateCount;
      if (m.fallback) modes[k].fallback = m.fallback;
    }
    const eng = p.modes && p.modes.engine;
    const singleText = (eng && eng.single && eng.single.text) || p.single?.text || "";
    const seven = eng && eng.sevenTwo;
    items.push({
      issue: p.issue,
      date: p.date,
      week: p.week,
      summary: p.summary || (p.issue + "期: " + singleText),
      single: singleText,
      sevenTwo: seven ? { red: fmt(seven.red), blue: fmt(seven.blue), cost: 28, bets: 14 } : undefined,
      modes: Object.keys(modes).length ? modes : undefined,
      source: eng && eng.source === "llm" ? "llm" : "local",
    });
    if (items.length >= 60) break;
  }
  fs.writeFileSync(path.join(DIR, "index.js"), "window.__PERIODS__ = " + JSON.stringify({ generatedAt: new Date().toISOString(), items }) + ";\n", "utf8");
  return items.length;
}

if (process.argv[1] && process.argv[1].endsWith("rebuild_periods_index.mjs")) {
  const n = rebuildPeriodsIndex();
  console.log("[periods-index] rebuilt items=" + n);
}
