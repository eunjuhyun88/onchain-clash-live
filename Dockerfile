# 온라인 쇼다운용: docker build -t onchain-clash . && docker run -p 8080:8080 -v $(pwd)/data:/app/data onchain-clash
FROM node:22-alpine
WORKDIR /app
COPY server.js feeds.js engine.js sim.js build.js config.json package.json ./
COPY public ./public
COPY src ./src
EXPOSE 8080
CMD ["node", "server.js", "--online"]
