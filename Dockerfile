FROM node:22-bookworm-slim

# System Python + curl (curl is used by the deploy health check).
# libatomic1: required by the Node binary bundled inside Playwright.
RUN apt-get update && apt-get install -y --no-install-recommends \
      python3 python3-venv python3-pip ca-certificates curl libatomic1 \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Node deps first for layer caching
COPY package.json package-lock.json* ./
RUN npm ci --omit=dev

# Python deps + Chromium. Debian 12 enforces PEP 668, so use a venv.
# --with-deps pulls in every shared library Chromium needs.
# Versions are pinned so an upstream release can't break a deploy; bump deliberately.
# Browsers go to a shared folder (not root's home) so the unprivileged user
# the app runs as can start them.
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright
RUN python3 -m venv /opt/venv \
 && /opt/venv/bin/pip install --no-cache-dir playwright==1.65.2 \
 && /opt/venv/bin/playwright install --with-deps chromium

ENV PATH="/opt/venv/bin:${PATH}"
ENV PYTHON_BIN=/opt/venv/bin/python3
ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=3000

COPY server.js VERSION ./
COPY lib ./lib
COPY public ./public
COPY report_download ./report_download

COPY docker-entrypoint.sh /usr/local/bin/mdmlens-start

# The deploy helper unpacks the source owner-only (umask 077) and COPY keeps
# that, so let the "node" user read the app (none of it is secret).
RUN chmod -R a+rX package.json package-lock.json server.js VERSION lib public report_download \
 && chmod 755 /usr/local/bin/mdmlens-start

EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD curl -fsS -o /dev/null "http://localhost:${PORT}/api/status" || exit 1
# Starts as root only to hand the data folder to the "node" user, then runs
# the server (and the report printer) as that user. See docker-entrypoint.sh.
ENTRYPOINT ["/usr/local/bin/mdmlens-start"]
CMD ["node", "server.js"]
