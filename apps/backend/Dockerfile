# One backend image for every Organization; identity and role come from the environment. Build from the repo root.
FROM node:22-alpine AS build
RUN corepack enable
WORKDIR /repo
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/backend apps/backend
COPY packages/business-messages packages/business-messages
COPY packages/convention packages/convention
RUN pnpm install --frozen-lockfile --filter @rd-v2/backend \
 && pnpm --filter @rd-v2/backend deploy --prod --legacy /out

FROM node:22-alpine
WORKDIR /app
COPY --from=build /out .
USER node
EXPOSE 3000
# Node runs the TypeScript sources directly (type stripping); there is no build step.
CMD ["node", "src/server.ts"]
