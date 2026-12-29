# Voice proxy (step 5, full track): WS <-> Nova 2 Sonic. See ../CONTRACT.md.
# Platform is pinned to linux/arm64: the Fargate task runs Amr64 (Graviton),
# AND a pinned single-platform base avoids Docker-29 containerd-store
# manifest-list images that the CDK asset push cannot publish ("content
# digest not found").
FROM --platform=linux/arm64 public.ecr.aws/docker/library/node:26-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npx esbuild src/server.ts --bundle --platform=node --target=node26 --outfile=dist/server.js

FROM --platform=linux/arm64 public.ecr.aws/docker/library/node:26-bookworm-slim
WORKDIR /app
COPY --from=build /app/dist/server.js ./server.js
ENV PORT=8080
EXPOSE 8080
USER node
CMD ["node", "server.js"]
