FROM node:20-slim

WORKDIR /app
COPY server.js ./

ENV NODE_ENV=production

EXPOSE 10000
CMD ["node", "server.js"]
