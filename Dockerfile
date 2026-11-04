# OnMind-XFM in a container (filesystem mode).
# Same code tree as the Lambda deployment (src/), no bundling step.
FROM oven/bun:1.4 AS base
WORKDIR /app

COPY package.json bun.lock* ./
RUN bun install --production

COPY src ./src

RUN useradd -m -u 10001 xfm && \
    mkdir -p /data/files && \
    chown -R xfm:xfm /app /data/files
USER xfm

ENV PORT=8793 \
    XFM_ENV=production \
    XFM_MODE=files \
    XFM_DATA_DIR=/data/files \
    XFM_ROOT=

EXPOSE 8793
VOLUME ["/data"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD bun -e "fetch('http://127.0.0.1:'+(process.env.PORT||8793)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["bun", "src/dev.js"]
