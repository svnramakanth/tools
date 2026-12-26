FROM node:22-bookworm-slim
WORKDIR /app/gpt
COPY gpt/package.json ./
RUN npm install --omit=dev --no-audit --no-fund && npm cache clean --force
COPY gpt/requireToolDep.js ./
COPY gpt/src ./src
COPY gpt/service ./service
ENV NODE_ENV=production
ENV PORT=8795
USER node
EXPOSE 8795
CMD ["node", "service/server.js"]
