FROM node:24-slim
WORKDIR /app

COPY package*.json ./
RUN npm install --omit=dev

# Linux yt-dlp binary (self-contained). index.js finds it as ./yt-dlp on non-Windows.
ADD https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp_linux /app/yt-dlp
RUN chmod +x /app/yt-dlp

COPY index.js ./
CMD ["node", "index.js"]
