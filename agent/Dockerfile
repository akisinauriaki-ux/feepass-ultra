FROM node:24-slim

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

ENV HOST=0.0.0.0
ENV PORT=8787
ENV SQLITE_PATH=/tmp/feepass.db
EXPOSE 8787

CMD ["node", "dist/index.js"]
