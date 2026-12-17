# Production image for citamo-bot (Node 24 + FFmpeg + yt-dlp in native Python venv)
FROM node:24-slim

# System dependencies: ffmpeg/ffprobe, poppler-utils (pdftoppm/pdfinfo), fonts, python3-venv for yt-dlp (noexec /tmp safe)
RUN apt-get update && \
    NARROW_FONT_PKG="fonts-liberation" && \
    if apt-cache show fonts-liberation-sans-narrow 2>/dev/null | grep -q '^Package: fonts-liberation-sans-narrow$'; then \
      NARROW_FONT_PKG="fonts-liberation-sans-narrow"; \
    fi && \
    apt-get install -y --no-install-recommends \
      ca-certificates \
      ffmpeg \
      fonts-dejavu-core \
      "$NARROW_FONT_PKG" \
      poppler-utils \
      python3 \
      python3-venv \
    && test -f /usr/share/fonts/truetype/liberation/LiberationSansNarrow-Regular.ttf \
    && rm -rf /var/lib/apt/lists/*

# Bust only the yt-dlp layer during scheduled refreshes (--build-arg YTDLP_CACHE_BUST=...)
ARG YTDLP_CACHE_BUST=1
RUN python3 -m venv /opt/ytdlp && \
    /opt/ytdlp/bin/pip install --no-cache-dir --upgrade pip "yt-dlp[default]" && \
    ln -s /opt/ytdlp/bin/yt-dlp /usr/local/bin/yt-dlp && \
    printf '%s\n' '--js-runtimes node' > /etc/yt-dlp.conf && \
    yt-dlp --version

WORKDIR /app

# Install production Node dependencies first for optimal layer caching
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

# Copy bot source files
COPY --chown=node:node index.js downloader.js sticker.js pdf.js ./
COPY --chown=node:node lib ./lib

# Pre-create mount points owned by non-root `node` (UID/GID 1000)
RUN mkdir -p /app/auth_info_baileys /app/temp /app/data && \
    chown -R node:node /app

USER node

ENV NODE_ENV=production \
    HOME=/tmp \
    XDG_CACHE_HOME=/tmp/.cache \
    TMPDIR=/app/temp

CMD ["node", "index.js"]
