FROM node:22-slim

WORKDIR /app

COPY package.json ./
COPY env.js mcp-server.js agent.js guard.js web-server.js ./

ENV NODE_ENV=production
ENV PORT=8080

EXPOSE 8080

CMD ["node", "web-server.js"]
