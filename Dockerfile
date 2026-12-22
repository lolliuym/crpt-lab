FROM node:22-slim
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build && npm prune --omit=dev && mkdir -p /data && chown -R node:node /data /app/.next
ENV NODE_ENV=production DATA_DIR=/data DATA_MODE=real MALLOC_ARENA_MAX=2
USER node
VOLUME /data
EXPOSE 81
HEALTHCHECK --interval=30s --timeout=6s --start-period=40s CMD node -e "fetch('http://127.0.0.1:'+(process.env.GATEWAY_PORT||process.env.PORT||81)+'/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "node_modules/next/dist/bin/next", "start", "-p", "3000", "-H", "127.0.0.1"]
