FROM node:22-alpine
WORKDIR /app

COPY package.json tsconfig.base.json ./
COPY apps/web/package.json apps/web/

RUN npm install --workspace=apps/web --include-workspace-root

COPY apps/web apps/web

RUN npm run build --workspace=apps/web

EXPOSE 5173
CMD ["npm", "run", "preview", "--workspace=apps/web"]
