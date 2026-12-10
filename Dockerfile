FROM node:22-bookworm-slim

# Install Python 3, ffmpeg, yt-dlp, and gallery-dl for media extraction alongside Express
RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 \
    python3-pip \
    ffmpeg \
    curl \
    ca-certificates \
    && pip3 install --no-cache-dir --break-system-packages "yt-dlp>=2024.10.07" "gallery-dl>=1.27.0" \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Install dependencies and build both Vite client & bundled Express server (dist-server/server.mjs)
COPY package.json ./
RUN npm install --no-audit --no-fund

COPY . .
RUN if [ -f bin/yt-dlp ]; then chmod +x bin/yt-dlp; fi && npm run build

ENV NODE_ENV=production
ENV PORT=8000
EXPOSE 8000

CMD ["npm", "start"]
