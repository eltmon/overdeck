# syntax=docker/dockerfile:1
# MCP relay (PAN-5491). Build from the repo root:
#   docker build -f services/mcp-relay/Dockerfile -t overdeck-mcp-relay .
# BuildKit reads services/mcp-relay/Dockerfile.dockerignore, an allow-list,
# so only the relay sources and the one contracts file enter the context.
FROM node:22-slim AS deps
WORKDIR /app/services/mcp-relay
COPY services/mcp-relay/package.json ./
RUN npm install --omit=dev --ignore-scripts --no-audit --no-fund --no-package-lock

FROM node:22-slim
# The relay runs by Node type stripping (Node >= 22.18); fail the build without it.
RUN node -e "process.exit(process.features.typescript ? 0 : 1)"
ENV NODE_ENV=production
WORKDIR /app
COPY packages/contracts/package.json packages/contracts/package.json
COPY packages/contracts/src/mcp-relay.ts packages/contracts/src/mcp-relay.ts
COPY services/mcp-relay/package.json services/mcp-relay/package.json
COPY services/mcp-relay/src services/mcp-relay/src
COPY --from=deps /app/services/mcp-relay/node_modules services/mcp-relay/node_modules
EXPOSE 8443
CMD ["node", "--disable-warning=ExperimentalWarning", "services/mcp-relay/src/main.ts"]
