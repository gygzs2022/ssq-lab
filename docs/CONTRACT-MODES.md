# 模式扩展契约 v2 (引擎模式 + 用户规则模式并排)

工作目录：项目根目录。本轮目标：**推荐区可切换 3 种模式**，每期三种模式都出号并归档，页面并排对比、各自回测。

## 一、模式定义

| 模式 id | 名称 | 说明 |
|---|---|---|
| `engine` | 引擎模式 | 现有 `assets/engine.js` 的推荐（含 `data/reco-override.json` 种子覆盖，131 期已重摇） |
| `user-v1` | 用户规则 v1 | 严格按用户原始 4 条规则（R3 在历史上从不触发） |
| `user-v2` | 用户规则 v2 | 改进版：让每条规则真正生效 |

### user-v1 规则（用户原文）
- R1 形态：奇偶比、区间比都 ≠ 上期开奖（区间 1-11 / 12-22 / 23-33）
- R2 重号：6 个红球中恰好 1 个是上期出现过的
- R3 冷号：近 100 期未出现过的红球，加入 1 个（历史上从未存在 → 通常不触发）
- R4 热号：近 100 期出现次数最多的 1 个红球，必须包含
- 蓝球（用户未定，按"冷蓝回补"补全）：近 30 期未出现的蓝球中，全量出现次数最多者；7+2 第二个蓝球取下一个不同号

### user-v2 规则（改进版）
- R1' 形态：同上且必须 ≠ 上期；额外要求奇偶比 ∈ {2:4, 3:3, 4:2}、区间比三个区都非 0
- R2 同上（恰好 1 个重号）
- R3' 冷号：必须含 **刚好 1 个** 当前遗漏 ≥ 15 期的红球（若不存在则取遗漏最大者）
- R4 同上（必须含近 100 期最热号）
- 蓝球：冷蓝（同上）+ 全量最热蓝球（不同号）；单式只买冷蓝

### 选注确定性规则（三种模式都必须同输入同输出）
1. 枚举 C(33,6)=1,107,568 全部组合，按规则过滤得候选集；
2. 从候选集中选一注：**最小化 |和值 − 100.82|**，并列时按号码字典序（先比第 1 个号，再比第 2 个号）；
3. 7+2 的第 7 个红球：在"不在已选 6 个、且不是上期红球"的号里，取近 100 期出现次数最多者（并列取小号）；
4. 蓝球按上文规则，确保两个蓝球互不相同。

## 二、数据契约（分析员产出，前端消费）

`data/periods/<issue>.json` 新增 `modes`（保留原有顶层 `single`/`sevenTwo` = engine 模式，向后兼容）：

```json
{
  "issue": "2026131",
  "modes": {
    "engine":   { "single": {"red":[4,9,13,14,22,24],"blue":16,"cost":2,"text":"04 09 13 14 22 24 + 16"},
                  "sevenTwo": {"red":[6,10,13,17,18,22,26],"blue":[12,16],"cost":28,"bets":14,"combos":[...],"text":"06 10 13 17 18 22 26 + 12 16"},
                  "rationale": ["..."] },
    "user-v1":  { "single": {...}, "sevenTwo": {...},
                  "rules": [{"id":"R1","title":"形态不同上期","status":"pass","evidence":"奇偶 2:4 ≠ 1:5；区间 2:2:2 ≠ 3:2:1"}],
                  "candidateCount": 76306 },
    "user-v2":  { ...同上... "candidateCount": 7686 }
  }
}
```

`data/periods/index.js` 的 items 增加：
```js
{ issue, date, week, summary, single, sevenTwo,        // 原有字段 = engine 模式文本
  modes: {
    "engine":  {"single":"04 09 13 14 22 24 + 16","sevenTwo":{"red":"06 10 13 17 18 22 26","blue":"12 16","cost":28,"bets":14}},
    "user-v1": {"single":"01 03 08 24 32 33 + 16","sevenTwo":{...,"red":"01 03 08 24 30 32 33","blue":"16 15"},"candidateCount":76306},
    "user-v2": {"single":"01 08 12 23 24 33 + 16","sevenTwo":{...,"red":"01 08 12 23 24 30 33","blue":"16 15"},"candidateCount":7686}
  }
}
```

## 三、规则引擎 API（分析员产出 `assets/rule-engine.js`，暴露 `window.SSQRules`）

```js
window.SSQRules = {
  VERSION, VARIANTS: ["user-v1","user-v2"],
  VARIANTS_META: { "user-v1": {title:"用户规则 v1", desc:"..."}, ... },
  RULES_META: { "user-v1": [{id:"R1", title, text}, ...], "user-v2": [...] },
  context(draws, targetIssue) => { prevRed, prevShape, hot, hotCount, omission[34], missing[], blue: {...} },
  candidates(draws, variant) => { list: [[6个号]], count, context },
  recommend(draws, variant) => { single, sevenTwo, rules, candidateCount },   // 自动取下一期
  backtest(draws, {variant, n}) => { n, avgRedHits, blueHitRate, anyPrizeCount, payout, returnRate }
}
```

## 四、验收基准（Lead 已独立算出，必须完全一致）

第 2026131 期（上期 2026130 = 01 02 06 16 20 28）：

| 模式 | 单式 | 7+2 | 候选数 |
|---|---|---|---|
| user-v1 | `01 03 08 24 32 33 + 16` | `01 03 08 24 30 32 33 + 16 15` | 76,306 |
| user-v2 | `01 08 12 23 24 33 + 16` | `01 08 12 23 24 30 33 + 16 15` | 7,686 |

最近 300 期单式回测（固定奖金口径，投入 600 元）：

| 模式 | 平均红球 | 蓝命中率 | 返奖率 |
|---|---|---|---|
| engine | 1.123 | 3.67% | 13.33% |
| user-v1 | 1.093 | 6.67% | 18.33% |
| user-v2 | 0.913 | 6.67% | 16.67% |
| random | 1.117 | 5.67% | 15.00% |

数据事实（用于证据文案）：近 100 期最热号 = 24（29 次）；近 100 期未出号 = 0 个；当前遗漏 ≥15 期的红号 = 08。

## 五、文件归属

| 负责人 | 写入 |
|---|---|
| 分析员 | `assets/rule-engine.js`（新建）、`scripts/analyze.mjs`、`reports/rule-engine.md` |
| 前端 | `index.html`、`assets/app.js`、`assets/styles.css` |
| Lead | `data/*`、`docs/*`、`README.md`、`scripts/verify_rules.cjs`（独立校验） |

## 六、前端要求（摘要）

1. 推荐区顶部加模式切换（3 个 tab/分段控件），切换后展示该模式的单式 + 7+2 与复制按钮；规则模式额外展示规则清单（每条 ✓/✗ + 证据）与候选数；
2. 新增板块「规则模式」：模式说明 + 三模式 20 期并排回放表（每期：engine/v1/v2/random 红球命中，含中奖标记）+ 回测汇总（平均红球/蓝命中率/中奖次数/返奖率）；
3. 数据优先取 `__PERIODS__` 归档中的 `modes`（保证"发布号 = 展示号 = 结算号"），缺失时用对应引擎重算兜底；
4. 保持既有 8 个板块不破坏、390px 无横向溢出、无外链。
