FROM node:22-slim

ENV NODE_ENV=production
WORKDIR /app

COPY package.json ./
RUN npm install --omit=dev

COPY server.js ./
COPY lib ./lib
COPY routes ./routes
COPY public ./public

EXPOSE 3000

CMD ["node", "server.js"]
