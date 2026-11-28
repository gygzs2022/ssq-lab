# 部署到飞牛 NAS (fnOS) —— 24 小时自运行

本目录是打包好的完整系统：抓取 + 三模式推荐 + 网页 + 分析报告 + 数据。它不依赖这台 Windows 电脑，NAS 开机即运行，关机重启自动恢复。

## 0. 前置检查

部署前确认以下信息：

| 项目 | 值 |
|---|---|
| 主机名 / IP | 你的 NAS 主机名 / 局域网 IP |
| 系统 | 飞牛 fnOS（或任意 Linux + Docker） |
| 已开放 | 80/443（网页），以及你用来传文件的 SMB/FTP 或文件管理 |
| SSH | 若用命令行方式，需在 fnOS 设置 → 终端与 SSH 中开启 |

## 1. 把压缩包放到 NAS

部署包：`deploy/ssq-nas-<时间戳>.tar.gz`（约 0.5 MB，Linux 路径友好；**不要用 zip**，Windows 打的 zip 路径分隔符在 Linux 解压会出错）。

任选一种：
- **SMB 共享**：在资源管理器打开 `\\<NAS-IP>\`，拷到共享目录；
- **FTP**：用 filezilla 等连 `<NAS-IP>`（账号同 NAS）；
- **fnOS 文件管理**：网页端直接上传。

建议目录：`/vol1/1000/lottery`（fnOS 存储卷路径，按实际卷号调整）。

解压后应看到：`docker-compose.yml`、`Dockerfile`、`server.mjs`、`index.html`、`assets/`、`data/`、`scripts/`、`reports/`。

## 2. 启动（推荐 Docker Compose）

**方式 A · fnOS 图形界面**
1. 应用中心确认「Docker」已安装并启动；
2. Docker → 项目（Compose）→ 新建项目；
3. 路径选 `/vol1/1000/lottery`，Compose 文件选 `docker-compose.yml`；
4. 点击部署，等待构建完成（首次约 1-3 分钟，纯 node 镜像，无 npm 依赖）。

**方式 B · SSH 命令行**
```bash
# fnOS 设置 → 终端与 SSH → 开启 SSH 后:
ssh 你的用户名@<NAS-IP>
cd /vol1/1000/lottery
sudo docker compose up -d --build
```

## 3. 验证

浏览器打开：**http://<NAS-IP>:8788**

- 顶部应显示最新期号与更新时间；
- 容器健康检查：`http://<NAS-IP>:8788/healthz` 返回 ok；
- 日志：`docker logs -f ssq-tracker`，或看 `data/tracker.log`

## 4. 它怎么自己运营

| 时间 | 行为 |
|---|---|
| 周二/四/日 21:10–23:40 | 每 60 秒探测官方开奖，发布即抓全量 → 重算三模式 → 写归档 → 推送 |
| 其他时间 | 每 10 分钟轻量探测 |
| 官方先发号码后补明细 | 自动识别并回填重算（已实测） |
| 每天 | 抓吉林省福彩政策/公益金（首次更新时触发，间隔 ≥20h） |

## 5. 可选增强（改 docker-compose.yml 的 environment 后重新部署）

```yaml
      NOTIFY_WEBHOOK: "https://ntfy.sh/你的随机主题"   # 更新后推送开奖+三模式号码
      REFRESH_TOKEN: "随机字符串"                      # 保护 /api/refresh?token=xxx
      LLM_API_KEY: "sk-xxxx"                          # 每期生成 AI 点评(DeepSeek 等)
      LLM_BASE_URL: "https://api.deepseek.com"
      LLM_MODEL: "deepseek-chat"
```

- 推送：POST JSON `{title,text,message,desp,...}`，兼容 ntfy / ServerChan / 自建；
- AI 点评：生成 `data/periods/<期号>.ai.md` 与 `reports/ai-notes.md`（每次约 0.001 元）；
- 不配置也能跑，全部功能为"确定性计算"，不依赖任何外部 AI。

## 6. 常用运维

```bash
docker compose restart          # 重启
docker compose down             # 停止
docker compose up -d --build    # 更新代码后重建
docker exec ssq-tracker node scripts/update.mjs   # 手动立即更新
```

数据备份：直接备份 `./data`（约 3MB，含 2395 期历史与期期归档）。

## 7. 关于"对话"

本容器**不含**对话式 AI 助手（那是 PC 上的 DSH 会话，无法跑在 NAS）。等价能力由两部分组成：
1. **确定性分析**：每期自动生成三模式号码 + 规则校验 + 回测统计，写入 `data/`、`reports/`，页面直接展示；
2. **可选 AI 点评**：配置 `LLM_API_KEY` 后，每期自动调用大模型写一段 200 字分析（公开数据 + 三模式号码），落盘到 `reports/ai-notes.md`，网页"分析归档"板块可见。

也就是说：**号码生成、结算、统计、政策监控、网页 全部在 NAS 上自动完成**；只有"和我随时聊天"这件事需要一台能跑 DSH 的电脑。