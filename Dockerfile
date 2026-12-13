# JailCoin image.
#
# Two stages so the build tools and the npm cache do not reach the runtime layer.
# Base: node:24-bookworm-slim. Debian and not Alpine because node:sqlite (the ledger
# driver) is a core module and I could not test the musl build here — no Docker on this
# machine. If you switch to -alpine, run the image once and check `node -e "require('node:sqlite')"`.

# --- stage 1: dependencies ---------------------------------------------------
# Installs the three dependency trees and nothing else, so a code edit does not
# re-download any of them. Both the API and the daily job need these.
FROM node:24-bookworm-slim AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
# The scraper keeps its own tree (cheerio), the daily job runs it as a child process.
COPY scraper/package.json scraper/package-lock.json ./scraper/
RUN cd scraper && npm ci --omit=dev && npm cache clean --force

# --- stage 2: the Svelte dashboard ------------------------------------------
# Built here, never on the server. The output is static files: one HTML file, one JS file,
# one CSS file. Vite hashes the asset names, so the API can cache them forever.
FROM node:24-bookworm-slim AS ui
WORKDIR /app/ui
COPY ui/package.json ui/package-lock.json ./
RUN npm ci && npm cache clean --force
COPY ui/ ./
RUN npm run build

# --- stage 3: runtime -------------------------------------------------------
# Plain Node, no build step. Non-root user, no secrets in any layer, one health check.
FROM node:24-bookworm-slim AS runtime
ENV NODE_ENV=production
WORKDIR /app

RUN groupadd --system --gid 10001 jailcoin \
 && useradd --system --uid 10001 --gid jailcoin --home-dir /app --shell /usr/sbin/nologin jailcoin

COPY --from=deps /app/node_modules ./node_modules
COPY --from=deps /app/scraper/node_modules ./scraper/node_modules
COPY package.json package-lock.json ./
COPY engine ./engine
COPY api ./api
COPY scraper/crawl.mjs scraper/profile.mjs scraper/reparse.mjs scraper/package.json ./scraper/
COPY --from=ui /app/ui/dist ./ui/dist
COPY ops ./ops
COPY README.md ./

# One writable place: the ledger, its WAL files, the pepper and the crawl snapshots live
# here. Mount a volume on /app/data. The image itself ships no data and no pepper.
# /app/scraper belongs to root, so a crawl must not write inside it: SNAPSHOT_ROOT points
# at the disk instead.
RUN mkdir -p /app/data/snapshots /app/data/anchors && chown -R jailcoin:jailcoin /app/data
USER jailcoin

ENV PORT=3000 \
    LEDGER_DB=/app/data/ledger.db \
    SNAPSHOT_ROOT=/app/data/snapshots
EXPOSE 3000

# No curl in the image: node's fetch does the same job and speaks to the same handler.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/v1/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

ENTRYPOINT ["/app/ops/docker/entrypoint.sh"]
CMD ["node", "api/server.mjs"]
