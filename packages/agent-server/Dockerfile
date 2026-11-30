FROM node:22-alpine AS base
RUN corepack enable
WORKDIR /app

FROM base AS build
COPY package.json pnpm-workspace.yaml tsconfig.base.json ./
COPY libs/agent-protocol ./libs/agent-protocol
COPY packages/agent-server ./packages/agent-server
RUN pnpm install --frozen-lockfile=false \
  && pnpm --filter @pantomime/agent-protocol build \
  && pnpm --filter @pantomime/agent-server build

FROM base AS runner
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /app/package.json /app/pnpm-workspace.yaml ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/libs ./libs
COPY --from=build /app/packages/agent-server ./packages/agent-server
WORKDIR /app/packages/agent-server
EXPOSE 8787
CMD ["node", "dist/main.js"]

