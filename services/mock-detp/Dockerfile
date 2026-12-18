# Mock D-ETP: its own image, database and lifecycle in BI's environment (spec §3.5). Build from the repo root.
FROM node:22-alpine AS build
RUN corepack enable
WORKDIR /repo
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY services/mock-detp services/mock-detp
COPY packages/convention packages/convention
RUN pnpm install --frozen-lockfile --filter @rd-v2/mock-detp \
 && pnpm --filter @rd-v2/mock-detp deploy --prod --legacy /out

FROM node:22-alpine
WORKDIR /app
COPY --from=build /out .
USER node
EXPOSE 3000
# Node runs the TypeScript sources directly (type stripping); there is no build step.
CMD ["node", "src/server.ts"]
