# Pebblo API. Build from the backend folder: docker build -t pebblo-api backend
FROM node:24-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

FROM node:24-alpine
# pg_dump and pg_restore for backups (same major version as the database, or newer).
RUN apk add --no-cache postgresql17-client
ARG RELEASE
ENV NODE_ENV=production PORT=4000 HOST=0.0.0.0 RELEASE=${RELEASE}
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY drizzle ./drizzle
COPY package.json ./
USER node
EXPOSE 4000
HEALTHCHECK --interval=15s --timeout=3s --start-period=20s CMD wget -qO- http://127.0.0.1:4000/health/ready >/dev/null || exit 1
# Migrations: run `node dist/db/migrate-cli.js` once per release before starting new servers (compose does this).
# Backups by hand: node dist/ops/backup-cli.js backup | list | verify | restore
# Moderation by hand: node dist/ops/admin-cli.js site | takedown | restore | suspend | unsuspend
CMD ["node", "dist/server.js"]
