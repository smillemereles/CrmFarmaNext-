FROM node:24-alpine
ENV NODE_ENV=production \
    PORT=3000 \
    CRM_DB=/data/crm.db \
    CRM_BACKUP_DIR=/data/backups
WORKDIR /app
COPY package.json ./
COPY server ./server
COPY public ./public
RUN mkdir -p /data && chown -R node:node /data
USER node
VOLUME ["/data"]
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s CMD wget -qO- http://127.0.0.1:3000/api/health || exit 1
CMD ["node", "--no-warnings", "server/index.js"]
