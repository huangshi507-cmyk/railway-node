# VLESS over WS node (node-server.js) — Render / Koyeb / any Docker host.
# Only node-server.js is copied (see .dockerignore); ws is installed in-image,
# so the wrangler-heavy package.json in this directory is not used.
FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production PORT=8080
RUN npm init -y >/dev/null \
 && npm install --omit=dev --no-audit --no-fund ws@^8.18.0 \
 && npm cache clean --force
COPY node-server.js ./
USER node
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
  CMD wget -qO- "http://127.0.0.1:${PORT:-8080}/" >/dev/null 2>&1 || exit 1
CMD ["node", "node-server.js"]
