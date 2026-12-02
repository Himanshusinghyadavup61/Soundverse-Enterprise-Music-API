FROM node:22-alpine AS base
WORKDIR /app

COPY package.json tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/
COPY apps/api/package.json apps/api/

RUN npm install --workspaces --include-workspace-root

COPY packages/shared packages/shared
COPY apps/api apps/api
COPY openapi.yaml ./openapi.yaml

RUN npm run build --workspace=packages/shared && npm run build --workspace=apps/api

ENV NODE_ENV=production
EXPOSE 3000

CMD ["sh", "-c", "node apps/api/dist/db/migrate.js && node apps/api/dist/server.js"]
