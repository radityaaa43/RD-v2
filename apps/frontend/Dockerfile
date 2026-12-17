# One frontend image for every Organization; BACKEND_URL names that Organization's own backend. Build from the repo root.
FROM node:22-alpine AS build
RUN corepack enable
WORKDIR /repo
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY apps/frontend apps/frontend
RUN pnpm install --frozen-lockfile --filter @rd-v2/frontend \
 && pnpm --filter @rd-v2/frontend build

FROM nginx:1.29-alpine
COPY apps/frontend/nginx.conf.template /etc/nginx/templates/default.conf.template
COPY --from=build /repo/apps/frontend/dist /usr/share/nginx/html
EXPOSE 8080
