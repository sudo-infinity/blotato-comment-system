FROM node:24-alpine

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY tsconfig.json ./
COPY migrations ./migrations
COPY src ./src

ENV NODE_ENV=production
EXPOSE 3000

# Overridden per process in docker-compose.yml and Procfile. One image, three roles.
CMD ["node", "--experimental-strip-types", "src/entrypoints/api.ts"]
