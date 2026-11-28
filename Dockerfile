# 双色球数据研究站 —— 常驻容器 (NAS 24h 运行)
# 零依赖: 仅用 Node 内置模块, 无需 npm install
FROM node:20-alpine

ENV TZ=Asia/Shanghai \
    HOST=0.0.0.0 \
    PORT=8788 \
    NODE_ENV=production

WORKDIR /app

# 只拷运行所需, 减少镜像体积
COPY server.mjs ./
COPY index.html ./
COPY assets ./assets
COPY scripts ./scripts
COPY data ./data
COPY reports ./reports
COPY docs ./docs
COPY README.md ./

RUN mkdir -p /app/data /app/reports && \
    node --check server.mjs && \
    node --check scripts/update.mjs && \
    node --check scripts/fetch_ssq.mjs

EXPOSE 8788

HEALTHCHECK --interval=60s --timeout=10s --start-period=20s --retries=3 \
    CMD node -e "fetch('http://127.0.0.1:8788/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "server.mjs"]
