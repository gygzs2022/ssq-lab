# 双色球数据研究站 · 15 年开奖研究与每期跟踪系统

> 可自托管常驻运行 · 数据官方来源 · 三模式推荐 · 自动分析 · 手机可用的站内对话与购彩台账

## 快速开始

需要 Node.js ≥ 18（只用内置模块，零依赖）。

```bash
node server.mjs          # 默认 http://127.0.0.1:8788，可用 PORT / HOST 覆盖
node scripts/update.mjs  # 抓取最新开奖 + 重算三模式推荐 + 生成分析
```

| 场景 | 地址 |
|---|---|
| 本机 | http://127.0.0.1:8788 |
| 局域网（手机/电脑） | http://<本机IP>:8788 |
| 健康检查 | http://<本机IP>:8788/healthz |

长期常驻见 [deploy/README-NAS.md](deploy/README-NAS.md)（飞牛 fnOS / 任意 Linux + Docker 均可）。

## 目录结构

| 路径 | 说明 |
|---|---|
| `index.html` | 单页应用（12 个板块） |
| `assets/` | 样式、引擎、规则引擎、对话脚本 |
| `server.mjs` | 静态服务 + 自动跟踪 + 对话/台账 API |
| `scripts/fetch_ssq.mjs` | 抓取 2011 年至今全部开奖（官方 API + 500.com 补全） |
| `scripts/analyze.mjs` | 统计 / 三模式推荐 / 回测 / 期次归档 |
| `scripts/note_gen.mjs` | 规则版自动分析（零成本） |
| `scripts/llm_note.mjs` | 大模型版点评（Anthropic / OpenAI 协议） |
| `scripts/fetch_jilin.mjs` | 吉林省福彩政策与公益金监控 |
| `data/history.json` | 2400+ 期全量数据 |
| `data/periods/` | 每期三模式归档 + `.ai.md` 分析 |
| `data/chat.json` | 站内对话记录（本地生成，不入库） |
| `data/ledger.json` | 购彩台账（本地生成，不入库） |
| `config/jilin-sources.json` | 吉林专区监控来源配置（可替换/增删） |

## 数据

- 2011-01-02 ~ 2026-11-12，共 **2395 期**；2013 年起来自中国福利彩票发行管理中心官方 API（含销售额/奖池/中奖明细），2011–2012 由 500.com 补全；
- 校验：红球频次 = 期数×6、无重复期号、无缺口；抓取失败自动重试并与旧数据合并，缩水自动拒写。

## 自动跟踪

- 周二/四/日 21:10–23:40 每 60 秒探测官方最新期号，发布即抓全量；其余时间每 10 分钟；
- 官方先发号码、后补明细时会自动识别并回填重算；
- 每期生成归档：`data/periods/<期号>.json`（三模式）+ `.ai.md`（分析）。

## 三种推荐模式

| 模式 | 说明 |
|---|---|
| 引擎模式 | 全量频次/近期热度/遗漏/形态过滤 + 确定性多样性层；支持 `data/reco-override.json` 种子重摇 |
| 用户规则 v1 | 用户原始 4 条规则（R1 形态≠上期、R2 恰好 1 重号、R3 冷号、R4 必含最热号） |
| 用户规则 v2 | 改进版：R3 改为遗漏≥15 恰好 1 个，R1 加形态上限，蓝球冷+热；严格集为空时三级降级 |

三模式每期都出号并归档，页面可切换、可并排回放、可对比 300 期回测。

## 自动分析（每期）

1. **规则版**（默认，零成本）：上期回顾 / 形态观察 / 下期号码 / 规则校验 / 回测口径 / 风险提示；
2. **大模型版**（配置 `LLM_API_KEY` 后自动覆盖）：同样结构，文字更自然，页面临近标记「大模型版」。

## 吉林专区数据源（可替换）

吉林专区的政策 / 公益金 / 本地中奖监控，来源完全可配置。默认内置 6 个渠道：吉林省民政厅、吉林省财政厅、中国福彩网公益金公告 / 政策法规 / 双色球开奖 API、吉林福彩网。

- 编辑 [`config/jilin-sources.json`](config/jilin-sources.json)：
  - 按 `id` 改 `name` / `url`：把「吉林福彩网」换成任意省级福彩官网或其他权威渠道；
  - `enabled: false`：停用某个来源（例如官网长期不可访问时）；
  - 新写一个 `id`：追加来源；`parser` 可选 `anchors`（通用链接列表）、`cwl-list`（中国福彩网栏目）、`cwl-policy`、`cwl-api`；
  - `urls`：同一栏目多页一起抓。
- 临时替换省级官网入口（不改文件）：

  ```bash
  JILIN_SOURCE_URLS="https://example.gov.cn/news/" node scripts/fetch_jilin.mjs
  ```

- 改完运行 `node scripts/fetch_jilin.mjs`；吉林专区会显示新来源与最近抓取状态，某个来源失败时自动降级到其余来源（状态标记 partial）。

## 按 IP 自动识别访问地区

省级官网入口不必写死成吉林：页面会按访客公网 IP 自动识别省份，也可手动切换。

- 配置在 [`config/regions.json`](config/regions.json)：31 个省级行政区的 `official` 官方入口（福彩中心 / 财政厅 / 民政厅），`monitored` 指定实际监控的省份（默认「吉林」），`geoApi` 可换成自建 IP 归属地接口（默认 `ip-api.com`，HTTP、免 Key）。
- 前端调用 `GET /api/region`：
  - 内网 / 环回地址（10/172.16–31/192.168/127/::1 等）→ `reason: private-ip`，使用默认地区；
  - 公网 IP → 查归属地并匹配省份，返回 `{ region, detected, auto: true }`；
  - 查询失败 / 境外 / 未收录省份 → 回退默认地区（`reason` 说明原因）；
  - 结果服务端缓存 6 小时，IP 只以掩码形式返回（如 `1.2.*.*`）。
- 页面「吉林专区 → 访问地区」卡片可手动切换省份：切换后「官方入口」与该省「本地中奖」随之变化，政策 / 公益金 / 告警仍来自 `monitored` 省份；选择记在浏览器 `localStorage`，点「按 IP 重新识别」恢复自动。
- 想把监控省份整体换成别的省（服务端全局，影响抓取）：

  ```bash
  REGION=广东 node scripts/fetch_jilin.mjs      # 抓取并用广东官方入口做基线
  REGION=广东 node server.mjs                   # 页面 / 接口显示广东
  ```

  也可以是 `config/regions.json` 的 `monitored` 字段（`REGION` 环境变量优先）。省级官网常年改版，链接失效时改配置里的 `url` 或把该项 `enabled: false` 即可。

## 页面结构（7 个 Tab）

页面已从长滚动改为标签页，只渲染当前 Tab，支持深链与记忆上次位置（`localStorage`）：

| Tab | 包含板块 | 直达链接 |
|---|---|---|
| 总览 | 最新开奖 + 下期倒计时 + 本期推荐（三模式切换） | `/#overview` |
| 推荐研究 | 规则模式说明 + 推荐命中追踪 + 跨模型对照 | `/#mode` |
| 对话 | 站内对话（可自动记账） | `/#chat` |
| 管账 | 购彩账本：KPI、累计盈亏曲线、逐期明细、分模式/分月汇总、CSV 导出 | `/#ledger` |
| 开奖数据 | 开奖表格 + 数据图表 | `/#data` |
| 概率分析 | 奖级概率、期望值、回测 | `/#prob` |
| 吉林专区 | 政策、公益金、本地中奖、兑奖规则 | `/#jilin` |
| 分析归档 | 自动分析（规则版/大模型版）+ 每期归档 | `/#notes` |

任意板块锚点（如 `#draws`）会自动切到对应 Tab 并滚动定位；Tab 支持方向键切换。

## 购彩账本（管账 Tab）

- **KPI**：累计投入、累计中奖、累计盈亏、回报率、期数/注数、期均投入；
- **累计盈亏曲线**：按开奖期号顺序绘制，正负分色，悬停可看单期；
- **记一笔**：期号 / 日期 / 模式 / 注数 / 投入 / 中奖 / 备注；同期号+同模式会覆盖更新，支持「编辑」「删除」；
- **按推荐自动填中奖**：用官方开奖与三模式推荐逐注结算（含 7+2 的 14 注）；
- **分模式 / 分月**统计，以及「最近 30/90 期」「按模式」筛选；
- **导出 CSV**（UTF-8 BOM，Excel 直接打开）；数据文件 `data/ledger.json`。

## 站内对话（手机可用）

- **对话**：NAS 调用大模型（默认火山方舟 Anthropic 协议 / `ark-code-latest`，关闭 thinking，约 10–15 秒/条），自动附带最新开奖、三模式号码、300 期回测与台账汇总；每小时限 40 条；
- **自动记账**：说「131期买了2注单式共4元，没中」→ 自动入账并回执；也可用表单精确录入；
- **自动结算**：选中已开奖期，点「按推荐自动填中奖」，按官方开奖与三模式推荐逐注结算；
- 数据仅存 NAS 本地（`data/chat.json`、`data/ledger.json`），除对话内容发给模型接口外不外传。
- **导出**：台账「导出 CSV」（UTF-8 BOM，Excel 直接打开，文本列防公式注入）；面板下方按模式统计期数/注数/投入/中奖/盈亏。

### 手机安装（PWA）

- iOS Safari：分享 → 添加到主屏幕；
- Android Chrome：菜单 → 安装应用 / 添加到主屏幕；
- 已提供 `manifest.webmanifest` + `sw.js`：独立图标启动、无地址栏、网络优先 + 离线兜底（断网可看上次缓存）。

## 环境变量（systemd `EnvironmentFile`、`.env` 或直接 export）

```
LLM_API_KEY=...              # 对话/点评用
LLM_PROTOCOL=anthropic       # anthropic | openai
LLM_BASE_URL=https://ark.cn-beijing.volces.com/api/plan/v1
LLM_MODEL=ark-code-latest
# NOTIFY_WEBHOOK=            # 每期推送
# REFRESH_TOKEN=             # 保护 /api/refresh
```

改完重启服务即可生效（`systemctl restart ssq-tracker`，或重新运行 `node server.mjs`）。

## 接口

| 接口 | 方法 | 说明 |
|---|---|---|
| `/api/status` | GET | 服务与数据状态 |
| `/api/refresh` | GET | 手动触发更新（可加 token） |
| `/api/chat` | POST | 对话（`{message, history}`） |
| `/api/chat/history` | GET | 对话历史 |
| `/api/chat/clear` | POST | 清空对话 |
| `/api/ledger` | GET/POST | 台账读取/写入/删除（`action=delete`） |

## 维护

```bash
systemctl status ssq-tracker        # systemd 部署时查看状态
docker compose logs -f              # Docker 部署时查看日志
tail -f data/tracker.log            # 跟踪日志
node scripts/update.mjs             # 手动更新一次
```

数据备份：直接备份整个 `data/` 目录（约 3MB）。

## 关于“规律”

双色球每注从 17,721,088 种等可能组合中抽取，各期独立。站内提供的频次、遗漏、形态统计是对历史的描述，**不能提高中奖概率**；「推荐命中追踪」用真实数据公开验证这一点。每 2 元长期期望回报约 0.98 元（返奖率约 49%）。

**请理性购彩、量力而行，未满 18 周岁不得购买。**
