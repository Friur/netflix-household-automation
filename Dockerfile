# Imagem enxuta (~930 MB vs ~2.4 GB da imagem oficial da Playwright):
# parte do Node Bookworm Slim e instala apenas o `chromium-headless-shell`
# (multi-arch: funciona em amd64 e arm64/Oracle Ampere), sem Firefox nem WebKit.
ARG NODE_VERSION=22-bookworm-slim

# --- Estágio 1: compilação ---------------------------------------------------
FROM node:${NODE_VERSION} AS builder

WORKDIR /build

COPY package.json yarn.lock ./
RUN yarn install --frozen-lockfile

COPY tsconfig.json ./
COPY src ./src
RUN yarn build

# --- Estágio 2: execução -----------------------------------------------------
FROM node:${NODE_VERSION}

ENV NODE_ENV=production \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright

WORKDIR /app

# `procps` fornece o `pgrep` usado pelo healthcheck do compose.yml.
RUN apt-get update && apt-get install -y --no-install-recommends procps \
    && rm -rf /var/lib/apt/lists/*

# Só as dependências de produção: o TypeScript e o tsx ficam no builder.
COPY package.json yarn.lock ./
RUN yarn install --frozen-lockfile --production && yarn cache clean \
    && ./node_modules/.bin/playwright install --with-deps chromium-headless-shell \
    && rm -rf /var/lib/apt/lists/*

COPY --from=builder /build/dist ./dist

# tmp/ guarda o storageState.json e precisa ser gravável pelo usuário não-root.
RUN mkdir -p tmp && chown -R node:node /app /ms-playwright
USER node

# --init no compose garante recolhimento de processos zumbi do Chromium.
CMD ["node", "dist/index.js"]
