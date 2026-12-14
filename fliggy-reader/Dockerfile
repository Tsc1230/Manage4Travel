FROM node:24-bookworm-slim
WORKDIR /reader
RUN apt-get update \
 && apt-get install -y --no-install-recommends chromium ca-certificates fonts-wqy-zenhei \
 && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --omit=dev --no-fund --no-audit && npm cache clean --force
COPY server.mjs reader.mjs ./
ENV NODE_ENV=production HOME=/tmp CHROMIUM_PATH=/usr/bin/chromium
USER node
HEALTHCHECK --interval=30s --start-period=5s --timeout=4s --retries=3 CMD node -e "fetch('http://127.0.0.1:3300/health').then(r=>process.exit(r.ok?0:1))"
CMD ["node","server.mjs"]
