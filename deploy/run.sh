#!/bin/sh
# 裸机运行(无 Docker 时): 需要 NAS 上已安装 Node.js >= 18
# 用法: sh run.sh
cd "$(dirname "$0")/.." || exit 1
export TZ=Asia/Shanghai HOST=0.0.0.0 PORT=8788
exec node server.mjs
