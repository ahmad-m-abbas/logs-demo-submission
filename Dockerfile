FROM oven/bun:1.3-alpine

WORKDIR /app
COPY package.json ./
COPY src ./src

EXPOSE 8080
CMD ["bun", "run", "src/index.ts"]
