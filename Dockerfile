# Stage 1: Build IT-Tools under /tools/ subpath
FROM node:20-alpine AS it-tools-builder

RUN apk add --no-cache git && npm install -g pnpm@9.11.0

WORKDIR /it-tools
RUN git clone --depth 1 https://github.com/CorentinTh/it-tools.git .

ENV CI=true
ENV BASE_URL=/tools/
RUN pnpm install --frozen-lockfile \
    && NODE_OPTIONS="--max-old-space-size=3072" pnpm exec vite build

# Stage 2: Lightweight Node.js server hosting /, /tools/, and /drop
FROM node:22-alpine AS runtime

WORKDIR /app

COPY package.json server.mjs ./
COPY lib ./lib
COPY public ./public
COPY --from=it-tools-builder /it-tools/dist ./public/tools

ENV NODE_ENV=production
ENV PORT=8080

EXPOSE 8080

CMD ["node", "server.mjs"]
