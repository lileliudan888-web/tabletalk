FROM node:24-alpine
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY src ./src
COPY public ./public
RUN mkdir -p data
ENV NODE_ENV=production
EXPOSE 3000
CMD ["node", "src/server.js"]
