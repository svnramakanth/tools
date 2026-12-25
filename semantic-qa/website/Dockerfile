FROM node:22-bookworm-slim
WORKDIR /app/semantic-qa
COPY semantic-qa/package.json semantic-qa/package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY semantic-qa/requireToolDep.js ./
COPY semantic-qa/src ./src
COPY semantic-qa/data ./data
COPY semantic-qa/models ./models
COPY semantic-qa/scripts/importUniversalQa.js semantic-qa/scripts/websiteCorpus.js ./scripts/
COPY semantic-qa/website ./website
COPY mysql-pg-migrate/src/lib/mojibakeRepair.js /app/mysql-pg-migrate/src/lib/mojibakeRepair.js
ENV NODE_ENV=production
USER node
CMD ["node", "website/server.js"]
