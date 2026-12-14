FROM node:24-alpine AS codex
RUN npm install --prefix /opt/codex --ignore-scripts --no-fund --no-audit @openai/codex@0.177.4 \
 && cp "$(find /opt/codex -type f -path '*/bin/codex' | head -1)" /usr/local/bin/codex \
 && /usr/local/bin/codex --version

FROM node:24-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY *.mjs *.d.mts index.html tsconfig.json vite.config.ts PHOTO_CREDITS.md THIRD_PARTY.md ./
COPY scripts/notices.mjs scripts/notices.mjs
COPY src/ src/
COPY public/ public/
RUN npm run build

FROM node:24-alpine
WORKDIR /app
ENV HOST=0.0.0.0 PORT=3000 DATA_DIR=/data NODE_ENV=production
RUN mkdir -m 0700 /data && chown node:node /data
COPY --from=build /app/node_modules/nodemailer/ ./node_modules/nodemailer/
COPY --from=build /app/dist/ ./dist/
COPY *.mjs package.json LICENSE ./
COPY --from=codex /usr/local/bin/codex /usr/local/bin/codex
COPY src/proposals.ts ./src/
ENV MANTU_CODEX_BIN=/usr/local/bin/codex
USER node
EXPOSE 3000
VOLUME ["/data"]
HEALTHCHECK --interval=30s --start-period=10s --timeout=5s --retries=3 CMD node -e "fetch('http://127.0.0.1:3000/api/health').then(r=>process.exit(r.ok?0:1))"
CMD ["node", "server.mjs"]
