# syntax=docker/dockerfile:1
# One image runs every service, worker and simulator (the command picks the entrypoint).
# `tools` stage = same sources plus dev dependencies: used for the test suite, scenario runner and load test.

FROM node:20-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY web/package.json web/
RUN npm ci
COPY . .
RUN node scripts/build.mjs && npm run build -w web

FROM build AS tools
ENV NODE_ENV=development
CMD ["npx", "vitest", "run", "--project", "unit"]

FROM node:20-alpine AS runtime
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
COPY web/package.json web/
RUN npm ci --omit=dev --workspaces=false && npm cache clean --force
COPY --from=build /app/dist ./dist
COPY --from=build /app/services ./services
COPY --from=build /app/web/dist ./web/dist
USER node
EXPOSE 8080
CMD ["node", "dist/services/gateway/main.js"]
